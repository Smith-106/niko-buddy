import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import i18n from "@/i18n"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { readFile, writeFileAtomic } from "@/commands/fs"
import { getFileCategory } from "@/lib/file-types"
import { formatOperationError } from "@/lib/format-operation-error"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  recordEditorBaseline,
  subscribeExternalDiskConflict,
  subscribeExternalFileAutoRefresh,
} from "@/lib/project-file-sync"
import { toast } from "@/lib/toast"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import { clearChapterUndoHistory } from "@/components/editor/writing-undo-history"
import {
  computeContentDigest,
  type DiskConflictState,
  type DiskContentDigest,
} from "@/components/editor/editor-disk-conflict-banner"
import {
  ChapterAdoptionUnavailableError,
  getCanonicalChapterPath,
  getChapterTitleFromPath,
  getChapterWriteCoordinator,
  isChapterPath,
  settleChapterRecoveryBodyWrite,
  type ChapterAdoptionLease,
  type ChapterTargetRelocation,
  type ChapterWriteFenceRefusal,
  type ChapterWriteIntent,
  type ChapterWriteRecovery,
} from "./preview-panel-helpers"
import {
  buildPreviewPanelWriteGate,
  clearPendingSaveTimer,
  executeChapterRelocation,
  getCachedChapterEditorHeader,
  getCachedChapterNumberFromMarkdown,
  getCachedNormalizedChapterWriting,
  isFlushableMarkdownPath,
  syncTitleInputWithRecovery,
  useChapterCoordinatorSubscription,
  useChapterDebouncedSave,
  useChapterFileLoader,
  useChapterLifecycleGuards,
  type ChapterLifecycleMessages,
  type InFlightSaveRecord,
} from "./preview-chapter-lifecycle-helpers"

export interface PreviewPanelWriteGateSnapshot {
  /** 被静默的编辑区文件（= 本次采纳写入的正式章）。 */
  path: string
  /** 采纳前编辑区里的正文（原样，未归一化），供采纳失败时保留未落盘内容。 */
  buffer: string
  /** 采纳前正在编辑的标题草稿与编辑态（未提交的标题输入不得丢）。 */
  titleDraft: string
  titleEditing: boolean
}

/**
 * `begin` 的受理结果：
 * - `idle`：采纳目标不是本编辑区正在显示的文件，不动编辑区（仍已在协调层登记栅栏）。
 * - `ready`：编辑区已让出旧输入并等完此前准入的真实 I/O，可以落正式采纳写入。
 * - `blocked`：同一目标已有采纳 lease 在途，本次采纳必须如实拒绝（不排队、不静默合并）。
 */
export type PreviewPanelAdoptionStart =
  | { status: "idle"; lease: ChapterAdoptionLease | null }
  | { status: "ready"; lease: ChapterAdoptionLease | null; snapshot: PreviewPanelWriteGateSnapshot }
  | { status: "blocked"; reason: "busy" | "cancelled" | "relocated"; relocation?: ChapterTargetRelocation }

/**
 * 采纳写入前的「同文件静默门」（G2 统一写入协议）。
 */
export interface PreviewPanelWriteGate {
  /** 正式采纳写入之前调用：同路径则让出编辑区并等全部在途写盘落定。 */
  begin(targetPath: string, owner?: object): Promise<PreviewPanelAdoptionStart>
  /** 采纳没有确认落盘（accept 抛错等）：按归属释放 lease 并恢复可编辑输入。 */
  abort(start: PreviewPanelAdoptionStart): void
  /** 可选：经编辑器受控保存管线提交正文变更（尊重 writeCoordinator 采纳围栏与防抖串行写盘）。 */
  applyEditorContent?: (targetPath: string, markdown: string) => boolean
}

export type ChapterCommitOutcome =
  | { status: "committed"; targetPath: string; markdown: string; stillCurrent: boolean }
  | { status: "fenced"; refusals: readonly ChapterWriteFenceRefusal[] }
  | { status: "failed"; error: unknown; recoveryPath: string }

export interface UsePreviewChapterLifecycleParams {
  adoptionLeaseRef: RefObject<ChapterAdoptionLease | null>
  adoptionRefreshPath: string
  adoptionRefreshToken: number
  adoptionRefreshTokenRef: RefObject<number>
  adoptionStartsRef: RefObject<Map<ChapterAdoptionLease, {
    snapshot: PreviewPanelWriteGateSnapshot | null
    admittedTail: Promise<void>
    handedOff: boolean
  }>>
  bumpDataVersion: () => void
  chapterTitleInputRef: RefObject<{ path: string | null; draft: string; editing: boolean; dirty: boolean; revision: number }>
  clearFinalChapterSaveForPath: (path: string) => void
  committedInputPathRef: RefObject<string | null>
  deAiAbortRef: RefObject<AbortController | null>
  deAiGenerationRef: RefObject<number>
  fileContent: string
  finalChapterSave: WikiState["finalChapterSave"]
  loadGenerationRef: RefObject<number>
  loadedFilePathRef: RefObject<string | null>
  loadedPathSeqRef: RefObject<{ path: string; seq: number } | null>
  loadingGuardWaitersRef: RefObject<Array<{ path: string; resolve: () => void }>>
  mountedRef: RefObject<boolean>
  observedSeqFor: (path: string) => number | undefined
  project: WikiState["project"]
  recoveredInputRef: RefObject<ChapterWriteRecovery | null>
  recoveryReloadToken: number
  saveTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  selectedFile: string | null
  setChapterTitleDraft: Dispatch<SetStateAction<string>>
  setChapterTitleEditing: Dispatch<SetStateAction<boolean>>
  setDeAiPreviewOpen: Dispatch<SetStateAction<boolean>>
  setDeAiProcessing: Dispatch<SetStateAction<boolean>>
  setFileContent: (content: string, path?: string | null) => void
  setFileTree: WikiState["setFileTree"]
  setLoadedFilePath: (path: string | null) => void
  setRecoveryReloadToken: Dispatch<SetStateAction<number>>
  setSaveStatus: Dispatch<SetStateAction<string>>
  setSelectionTransformOpen: Dispatch<SetStateAction<boolean>>
  setShowCognition: Dispatch<SetStateAction<boolean>>
  showCognition: boolean
  t: TFunction
  tRef: RefObject<TFunction>
  writeCoordinator: ReturnType<typeof getChapterWriteCoordinator>
  writeOwnerRef: RefObject<object>
}

const LIFECYCLE_MESSAGES: ChapterLifecycleMessages = {
  get adoptionCommittedFallback() {
    return i18n.t("preview.lifecycle.adoptionCommittedFallback")
  },
  get adoptionUnconfirmedFallback() {
    return i18n.t("preview.lifecycle.adoptionUnconfirmedFallback")
  },
  get chapterTreeRefreshFailedPrefix() {
    return i18n.t("preview.lifecycle.chapterTreeRefreshFailedPrefix")
  },
  get leaveFlushFailedPrefix() {
    return i18n.t("preview.lifecycle.leaveFlushFailedPrefix")
  },
  get pendingTitleRetained() {
    return i18n.t("preview.lifecycle.pendingTitleRetained")
  },
  get readErrorRetainedSuffix() {
    return i18n.t("preview.lifecycle.readErrorRetainedSuffix")
  },
}

class ExternalDiskConflictError extends Error {
  readonly path: string
  constructor(path: string) {
    super(`External disk modification detected for ${path}`)
    this.name = "ExternalDiskConflictError"
    this.path = path
  }
}

function useDiskConflictGuard(
  selectedFile: string | null,
  selectedFileRef: RefObject<string | null>,
  mountedRef: RefObject<boolean>,
) {
  const baselineDigestsRef = useRef<Map<string, DiskContentDigest>>(new Map())
  const [diskConflict, setDiskConflict] = useState<DiskConflictState | null>(null)
  const diskConflictRef = useRef<DiskConflictState | null>(null)
  diskConflictRef.current = diskConflict

  useEffect(() => {
    if (!diskConflictRef.current) return
    if (!selectedFile || normalizePath(diskConflictRef.current.path) !== normalizePath(selectedFile)) {
      setDiskConflict(null)
    }
  }, [selectedFile])

  const recordBaseline = useCallback((path: string, content: string) => {
    baselineDigestsRef.current.set(normalizePath(path), computeContentDigest(content))
    recordEditorBaseline(path, content)
  }, [])

  const clearDiskConflictForPath = useCallback((path: string) => {
    if (diskConflictRef.current && normalizePath(diskConflictRef.current.path) === normalizePath(path)) {
      setDiskConflict(null)
    }
  }, [])

  useEffect(() => {
    return subscribeExternalDiskConflict((notice) => {
      if (!mountedRef.current || selectedFileRef.current === null) return
      if (normalizePath(selectedFileRef.current) !== normalizePath(notice.path)) return
      setDiskConflict(notice)
    })
  }, [mountedRef, selectedFileRef])

  const verifyBeforeWrite = useCallback(async (
    path: string,
    localContent: string,
    forceOverwrite = false,
  ): Promise<boolean> => {
    if (forceOverwrite || !isTauri()) return true
    const normKey = normalizePath(path)
    const baseline = baselineDigestsRef.current.get(normKey)
    if (!baseline) return true

    let diskContent: string
    try {
      diskContent = await readFile(path)
    } catch (err) {
      if (isFileNotFoundError(err)) {
        return true
      }
      logger.warn("PreviewChapterLifecycle", "Disk conflict pre-check read failed; blocking save (fail-closed)", {
        path,
        error: toErrorMessage(err),
      })
      throw err
    }

    const diskDigest = computeContentDigest(diskContent)
    if (diskDigest.hash === baseline.hash && diskDigest.byteLength === baseline.byteLength) {
      return true
    }
    if (diskContent === localContent) {
      baselineDigestsRef.current.set(normKey, diskDigest)
      recordEditorBaseline(path, diskContent)
      return true
    }

    if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normKey) {
      setDiskConflict({
        path,
        diskContent,
        localContent,
        detectedAt: Date.now(),
      })
    }
    return false
  }, [mountedRef, selectedFileRef])

  const guard = useMemo(() => ({
    diskConflictRef,
    setDiskConflict,
    recordBaseline,
    clearDiskConflictForPath,
    verifyBeforeWrite,
  }), [clearDiskConflictForPath, recordBaseline, verifyBeforeWrite])

  return { diskConflict, guard }
}

type DiskConflictGuardActions = ReturnType<typeof useDiskConflictGuard>["guard"]

/** 唯一实际正文写入入口 hook。 */
function useCommitChapter(
  params: UsePreviewChapterLifecycleParams,
  selectedFileRef: RefObject<string | null>,
  lastLoadedRef: RefObject<string>,
  fileContentRef: RefObject<string>,
  diskGuard: DiskConflictGuardActions,
) {
  const {
    bumpDataVersion,
    chapterTitleInputRef,
    clearFinalChapterSaveForPath,
    committedInputPathRef,
    loadedPathSeqRef,
    mountedRef,
    project,
    recoveredInputRef,
    saveTimerRef,
    setFileContent,
    setFileTree,
    setLoadedFilePath,
    setSaveStatus,
    writeCoordinator,
  } = params

  return useCallback(async (
    intent: ChapterWriteIntent,
    path: string,
    markdown: string,
    options?: { verifyAfterWrite?: (targetPath: string, markdown: string) => Promise<void>; forceOverwrite?: boolean },
  ): Promise<ChapterCommitOutcome> => {
    if (selectedFileRef.current === null || normalizePath(selectedFileRef.current) === normalizePath(path)) {
      clearPendingSaveTimer(saveTimerRef)
    }
    const normalized = getCachedNormalizedChapterWriting(markdown)
    const targetPath = await getCanonicalChapterPath(path, normalized, getCachedChapterNumberFromMarkdown(normalized))
    let deleteIssued = false
    const admission = writeCoordinator.admitMutation(intent, [path, targetPath], async () => {
      const isRelocation = normalizePath(targetPath) !== normalizePath(path)
      if (!options?.forceOverwrite) {
        const safeSource = await diskGuard.verifyBeforeWrite(path, normalized, false)
        if (!safeSource) throw new ExternalDiskConflictError(path)
        if (isRelocation) {
          const safeTarget = await diskGuard.verifyBeforeWrite(targetPath, normalized, false)
          if (!safeTarget) throw new ExternalDiskConflictError(targetPath)
        }
      }
      await writeFileAtomic(targetPath, normalized)
      diskGuard.recordBaseline(targetPath, normalized)
      diskGuard.clearDiskConflictForPath(targetPath)
      void syncWikiFtsAfterWrite(project?.path, [targetPath])
      if (options?.verifyAfterWrite) await options.verifyAfterWrite(targetPath, normalized)
      if (isRelocation) {
        await executeChapterRelocation({
          intent,
          path,
          targetPath,
          normalized,
          project,
          writeCoordinator,
          localRefs: { selectedFileRef, lastLoadedRef, fileContentRef },
          chapterTitleInputRef,
          loadedPathSeqRef,
          committedInputPathRef,
          setLoadedFilePath,
          setFileContent,
          setFileTree,
          treeRefreshWarnPrefix: LIFECYCLE_MESSAGES.chapterTreeRefreshFailedPrefix,
          onDeleteIssued: () => { deleteIssued = true },
        })
      }
      const latestSelected = useWikiStore.getState().selectedFile
      if (intent.kind !== "final-save") {
        clearFinalChapterSaveForPath?.(path)
        if (isRelocation) clearFinalChapterSaveForPath?.(targetPath)
      }
      if (latestSelected !== null && normalizePath(latestSelected) === normalizePath(targetPath)) {
        fileContentRef.current = normalized
        lastLoadedRef.current = normalized
        chapterTitleInputRef.current = { ...chapterTitleInputRef.current, path: targetPath }
        loadedPathSeqRef.current = { path: targetPath, seq: writeCoordinator.currentSequence() }
        setFileContent(normalized, targetPath)
        if (mountedRef.current && intent.kind !== "final-save") setSaveStatus("")
        if (!writeCoordinator.isFenced(path) && !writeCoordinator.isFenced(targetPath)) setLoadedFilePath(targetPath)
      }
      settleChapterRecoveryBodyWrite(writeCoordinator, intent, targetPath, normalized)
      bumpDataVersion()
    })
    if (admission.kind === "fenced") return { status: "fenced", refusals: admission.refusals }
    if (intent.kind === "title" || intent.kind === "final-save") {
      writeCoordinator.dropRecovery(path)
      if (recoveredInputRef.current?.path === normalizePath(path)) recoveredInputRef.current = null
    }
    try {
      await admission.result
    } catch (error) {
      return { status: "failed", error, recoveryPath: deleteIssued ? targetPath : path }
    }
    return { status: "committed", targetPath, markdown: normalized, stillCurrent: admission.isCurrent() }
  }, [bumpDataVersion, chapterTitleInputRef, clearFinalChapterSaveForPath, committedInputPathRef, diskGuard, fileContentRef, lastLoadedRef, loadedPathSeqRef, mountedRef, project, recoveredInputRef, saveTimerRef, selectedFileRef, setFileContent, setFileTree, setLoadedFilePath, setSaveStatus, writeCoordinator])
}

function useCommitPlainMarkdown(
  params: Pick<
    UsePreviewChapterLifecycleParams,
    "bumpDataVersion" | "mountedRef" | "project" | "setSaveStatus" | "writeCoordinator"
  >,
  lastLoadedRef: RefObject<string>,
  diskGuard: DiskConflictGuardActions,
) {
  const { bumpDataVersion, mountedRef, project, setSaveStatus, writeCoordinator } = params

  return useCallback(async (
    intent: ChapterWriteIntent,
    path: string,
    markdown: string,
    options?: { forceOverwrite?: boolean },
  ): Promise<{ status: "committed" } | { status: "fenced"; refusals: readonly ChapterWriteFenceRefusal[] } | { status: "failed"; error: unknown }> => {
    const admission = writeCoordinator.admitMutation(intent, [path], async () => {
      const safe = await diskGuard.verifyBeforeWrite(path, markdown, Boolean(options?.forceOverwrite))
      if (!safe) throw new ExternalDiskConflictError(path)
      await writeFileAtomic(path, markdown)
      diskGuard.recordBaseline(path, markdown)
      diskGuard.clearDiskConflictForPath(path)
      void syncWikiFtsAfterWrite(project?.path, [path])
      if (mountedRef.current && useWikiStore.getState().selectedFile === path) {
        lastLoadedRef.current = markdown
        setSaveStatus("")
      }
      settleChapterRecoveryBodyWrite(writeCoordinator, intent, path, markdown)
      bumpDataVersion()
    })
    if (admission.kind === "fenced") return { status: "fenced", refusals: admission.refusals }
    try {
      await admission.result
    } catch (error) {
      return { status: "failed", error }
    }
    return { status: "committed" }
  }, [bumpDataVersion, diskGuard, lastLoadedRef, mountedRef, project, setSaveStatus, writeCoordinator])
}

function useRetainUnsavedRecovery(
  params: Pick<UsePreviewChapterLifecycleParams, "chapterTitleInputRef" | "tRef" | "writeCoordinator">,
) {
  const { chapterTitleInputRef, tRef, writeCoordinator } = params
  return useCallback((path: string, markdown: string, isDiskConflict = true) => {
    const message = isDiskConflict
      ? tRef.current("editor.diskConflict.leaveConflictRetained", {
          defaultValue: "External disk change detected when leaving chapter; unsaved edits were preserved for recovery.",
        })
      : tRef.current("editor.diskConflict.leaveWriteFailedRetained", {
          defaultValue: "Background save failed after leaving file; unsaved edits were preserved for recovery.",
        })
    const pendingTitle = chapterTitleInputRef.current
    const hasPendingTitle = pendingTitle.path === path
    writeCoordinator.retainRecovery({
      path,
      buffer: markdown,
      titleDraft: hasPendingTitle ? pendingTitle.draft : "",
      titleEditing: hasPendingTitle ? pendingTitle.editing : false,
      message,
    })
    toast.error(message)
  }, [chapterTitleInputRef, tRef, writeCoordinator])
}

function useDiskConflictResolvers(params: {
  diskGuard: DiskConflictGuardActions
  commitChapter: ReturnType<typeof useCommitChapter>
  commitPlainMarkdown: ReturnType<typeof useCommitPlainMarkdown>
  fileContentRef: RefObject<string>
  lastLoadedRef: RefObject<string>
  loadedPathSeqRef: UsePreviewChapterLifecycleParams["loadedPathSeqRef"]
  mountedRef: RefObject<boolean>
  observedSeqFor: (path: string) => number | undefined
  saveTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  selectedFileRef: RefObject<string | null>
  setFileContent: (content: string, path?: string | null) => void
  setSaveStatus: Dispatch<SetStateAction<string>>
  bumpDataVersion: () => void
  t: TFunction
  writeCoordinator: ReturnType<typeof getChapterWriteCoordinator>
}) {
  const {
    diskGuard, commitChapter, commitPlainMarkdown, fileContentRef, lastLoadedRef, loadedPathSeqRef,
    mountedRef, observedSeqFor, saveTimerRef, selectedFileRef, setFileContent, setSaveStatus,
    bumpDataVersion, t, writeCoordinator,
  } = params
  const [diskConflictResolving, setDiskConflictResolving] = useState(false)

  const resolveDiskConflictKeepLocal = useCallback(async () => {
    const conflict = diskGuard.diskConflictRef.current
    if (!conflict) return
    setDiskConflictResolving(true)
    try {
      const isActiveFile =
        selectedFileRef.current !== null
        && normalizePath(selectedFileRef.current) === normalizePath(conflict.path)
      const contentToWrite = isActiveFile ? (fileContentRef.current ?? conflict.localContent) : conflict.localContent
      const intent = writeCoordinator.captureIntent("debounce-save", conflict.path, observedSeqFor(conflict.path))
      // STD-001：非章节 Markdown 原路径直接覆写，绝不走 commitChapter（防止章节格式化与 relocate 误删设定页）。
      const outcome = isChapterPath(conflict.path)
        ? await commitChapter(intent, conflict.path, contentToWrite, { forceOverwrite: true })
        : await commitPlainMarkdown(intent, conflict.path, contentToWrite, { forceOverwrite: true })
      if (outcome.status === "committed") {
        diskGuard.setDiskConflict(null)
      } else if (outcome.status === "fenced") {
        logger.warn("PreviewChapterLifecycle", "Force overwrite disk conflict fenced by active adoption", {
          path: conflict.path,
        })
        if (mountedRef.current) {
          setSaveStatus(t("editor.diskConflict.fencedBusy", {
            defaultValue: "Another write operation is in progress; please retry shortly.",
          }))
        }
      } else if (outcome.status === "failed") {
        logger.warn("PreviewChapterLifecycle", "Force overwrite disk conflict failed", {
          path: conflict.path,
          error: toErrorMessage(outcome.error),
        })
        if (mountedRef.current) setSaveStatus(formatOperationError(t, outcome.error))
      }
    } finally {
      if (mountedRef.current) setDiskConflictResolving(false)
    }
  }, [commitChapter, commitPlainMarkdown, diskGuard, fileContentRef, mountedRef, observedSeqFor, selectedFileRef, setSaveStatus, t, writeCoordinator])

  const resolveDiskConflictReloadDisk = useCallback(async () => {
    const conflict = diskGuard.diskConflictRef.current
    if (!conflict) return
    clearPendingSaveTimer(saveTimerRef)
    setDiskConflictResolving(true)
    try {
      let freshContent = conflict.diskContent
      try {
        freshContent = await readFile(conflict.path)
      } catch (err) {
        logger.warn("PreviewChapterLifecycle", "Reload disk conflict fallback to snapshot", {
          path: conflict.path,
          error: toErrorMessage(err),
        })
      }
      if (
        !mountedRef.current
        || selectedFileRef.current === null
        || normalizePath(selectedFileRef.current) !== normalizePath(conflict.path)
      ) {
        return
      }
      clearChapterUndoHistory(conflict.path)
      fileContentRef.current = freshContent
      lastLoadedRef.current = freshContent
      loadedPathSeqRef.current = { path: conflict.path, seq: writeCoordinator.currentSequence() }
      diskGuard.recordBaseline(conflict.path, freshContent)
      diskGuard.setDiskConflict(null)
      setFileContent(freshContent, conflict.path)
      setSaveStatus("")
      bumpDataVersion()
    } finally {
      if (mountedRef.current) setDiskConflictResolving(false)
    }
  }, [bumpDataVersion, diskGuard, fileContentRef, lastLoadedRef, loadedPathSeqRef, mountedRef, saveTimerRef, selectedFileRef, setFileContent, setSaveStatus, writeCoordinator])

  return { diskConflictResolving, resolveDiskConflictKeepLocal, resolveDiskConflictReloadDisk }
}

function syncPendingAdoptionDraftBuffer(
  adoptionStarts: UsePreviewChapterLifecycleParams["adoptionStartsRef"]["current"],
  writeCoordinator: UsePreviewChapterLifecycleParams["writeCoordinator"],
  selectedFile: string,
  markdown: string,
): void {
  for (const [lease, record] of adoptionStarts) {
    if (record.snapshot?.path !== selectedFile || record.handedOff) continue
    record.snapshot.buffer = markdown
    const entry = writeCoordinator.recoveryForAdoption(lease)
    if (entry) writeCoordinator.retainRecovery({ ...entry, buffer: markdown })
  }
}

function isLeaveFlushRedundant(
  path: string,
  markdown: string,
  lastLoaded: string,
  inFlightSave: InFlightSaveRecord | null,
): boolean {
  const persistedMarkdown = isChapterPath(path) ? getCachedNormalizedChapterWriting(markdown) : markdown
  if (markdown === lastLoaded || persistedMarkdown === lastLoaded) return true
  return inFlightSave !== null
    && inFlightSave.path === normalizePath(path)
    && inFlightSave.markdown === persistedMarkdown
}

/** 封装离开前刷盘与编辑器保存回调（保留既有覆盖率守卫）。 */
function useChapterSaveCallbacks(
  params: UsePreviewChapterLifecycleParams,
  commitChapter: ReturnType<typeof useCommitChapter>,
  commitPlainMarkdown: ReturnType<typeof useCommitPlainMarkdown>,
  scheduleSave: (path: string, persistedMarkdown: string, observedSeq?: number, immediate?: boolean) => void,
  saveRefs: {
    lastLoadedRef: RefObject<string>
    fileContentRef: RefObject<string>
    inFlightSaveRef: RefObject<InFlightSaveRecord | null>
  },
  retainUnsavedRecovery: (path: string, markdown: string, isDiskConflict?: boolean) => void,
) {
  const { lastLoadedRef, fileContentRef, inFlightSaveRef } = saveRefs
  const {
    adoptionStartsRef,
    committedInputPathRef,
    finalChapterSave,
    loadedFilePathRef,
    mountedRef,
    observedSeqFor,
    recoveredInputRef,
    saveTimerRef,
    selectedFile,
    setFileContent,
    writeCoordinator,
  } = params

  const flushPlainMarkdownBeforeLeave = useCallback(async (path: string, markdown: string, observedSeq?: number) => {
    const intent = writeCoordinator.captureIntent("leave-flush", path, observedSeq)
    const outcome = await commitPlainMarkdown(intent, path, markdown)
    if (outcome.status === "failed") {
      if (outcome.error instanceof ExternalDiskConflictError) {
        retainUnsavedRecovery(path, markdown, true)
        return
      }
      console.error(LIFECYCLE_MESSAGES.leaveFlushFailedPrefix, outcome.error)
    }
  }, [commitPlainMarkdown, retainUnsavedRecovery, writeCoordinator])

  const flushChapterBeforeLeave = useCallback(async (path: string | null, markdown: string) => {
    if (!isFlushableMarkdownPath(path)) return
    clearPendingSaveTimer(saveTimerRef)
    const observedSeq = observedSeqFor(path)
    if (writeCoordinator.wasRelocatedSince(path, observedSeq)) return
    if (finalChapterSave?.saving && finalChapterSave.filePath === path) return
    if (writeCoordinator.peekRecovery(path)
      && (recoveredInputRef.current?.path === normalizePath(path) || loadedFilePathRef.current !== path)) return
    if (isLeaveFlushRedundant(path, markdown, lastLoadedRef.current, inFlightSaveRef.current)) return
    if (!isChapterPath(path)) {
      await flushPlainMarkdownBeforeLeave(path, markdown, observedSeq)
      return
    }
    const intent = writeCoordinator.captureIntent("leave-flush", path, observedSeq)
    const outcome = await commitChapter(intent, path, markdown)
    if (outcome.status === "failed") {
      if (outcome.error instanceof ExternalDiskConflictError) {
        retainUnsavedRecovery(path, markdown, true)
        return
      }
      if (outcome.error instanceof ChapterAdoptionUnavailableError && outcome.error.reason === "relocated") return
      console.error(LIFECYCLE_MESSAGES.leaveFlushFailedPrefix, outcome.error)
    }
  }, [commitChapter, finalChapterSave, flushPlainMarkdownBeforeLeave, inFlightSaveRef, lastLoadedRef, loadedFilePathRef, observedSeqFor, recoveredInputRef, retainUnsavedRecovery, saveTimerRef, writeCoordinator])

  const handleSave = useCallback((markdown: string, explicitSave = false, options?: { immediate?: boolean }) => {
    /* v8 ignore next -- async unmount/selection race guard before committing chapter input */
    if (!selectedFile || !mountedRef.current || useWikiStore.getState().selectedFile !== selectedFile
      || committedInputPathRef.current !== selectedFile) return
    const observedSeq = observedSeqFor(selectedFile)
    if (writeCoordinator.wasRelocatedSince(selectedFile, observedSeq)) {
      clearPendingSaveTimer(saveTimerRef)
      return
    }
    const persistedMarkdown = isChapterPath(selectedFile) ? getCachedNormalizedChapterWriting(markdown) : markdown
    const recovery = writeCoordinator.peekRecovery(selectedFile)
    const recoveredBuffer = recovery?.buffer ?? recoveredInputRef.current?.buffer
    if (recovery && recoveredBuffer !== undefined && !explicitSave
      && persistedMarkdown === getCachedNormalizedChapterWriting(recoveredBuffer)) return
    setFileContent(markdown, selectedFile)
    fileContentRef.current = markdown
    syncPendingAdoptionDraftBuffer(adoptionStartsRef.current, writeCoordinator, selectedFile, markdown)
    if (writeCoordinator.isFenced(selectedFile)) return
    if (persistedMarkdown === lastLoadedRef.current && !explicitSave) return
    if (recovery) {
      writeCoordinator.retainRecovery({ ...recovery, buffer: markdown, adoptionCommitted: false })
      recoveredInputRef.current = null
    }
    const immediate = Boolean(options?.immediate || (explicitSave && recovery))
    scheduleSave(selectedFile, persistedMarkdown, observedSeq, immediate)
  }, [adoptionStartsRef, committedInputPathRef, fileContentRef, lastLoadedRef, mountedRef, observedSeqFor, recoveredInputRef, saveTimerRef, scheduleSave, selectedFile, setFileContent, writeCoordinator])

  return { flushChapterBeforeLeave, handleSave }
}

function useAdoptionLeaseControls(
  params: Pick<
    UsePreviewChapterLifecycleParams,
    "adoptionLeaseRef" | "adoptionStartsRef" | "committedInputPathRef" | "loadingGuardWaitersRef" | "writeCoordinator"
  >,
) {
  const { adoptionLeaseRef, adoptionStartsRef, committedInputPathRef, loadingGuardWaitersRef, writeCoordinator } = params

  const awaitLoadingGuardCommit = useCallback((expectedPath: string) => {
    if (committedInputPathRef.current !== expectedPath) return Promise.resolve()
    return new Promise<void>((resolve) => {
      loadingGuardWaitersRef.current.push({ path: expectedPath, resolve })
    })
  }, [committedInputPathRef, loadingGuardWaitersRef])

  const releaseOwnAdoption = useCallback((expectedPath?: string, expectedLease?: ChapterAdoptionLease | null) => {
    const lease = expectedLease ?? (expectedPath === undefined
      ? adoptionLeaseRef.current
      : Array.from(adoptionStartsRef.current.keys()).find((entry) => normalizePath(entry.path) === normalizePath(expectedPath)))
    if (!lease) return false
    if (expectedPath !== undefined && normalizePath(lease.path) !== normalizePath(expectedPath)) return false
    const released = writeCoordinator.releaseAdoption(lease)
    if (released && adoptionLeaseRef.current === lease) adoptionLeaseRef.current = null
    if (released) adoptionStartsRef.current.delete(lease)
    return released
  }, [adoptionLeaseRef, adoptionStartsRef, writeCoordinator])

  return { awaitLoadingGuardCommit, releaseOwnAdoption }
}

/** 预览区章节生命周期编排 hook：统一管理装载、防抖保存、离开刷盘、恢复与采纳写入门。 */
export function usePreviewChapterLifecycle(params: UsePreviewChapterLifecycleParams) {
  const {
    adoptionLeaseRef, adoptionStartsRef, chapterTitleInputRef, committedInputPathRef,
    fileContent, loadedPathSeqRef, mountedRef, recoveredInputRef, saveTimerRef, selectedFile,
    setChapterTitleDraft, setChapterTitleEditing, setFileContent, setLoadedFilePath,
    setSaveStatus, writeCoordinator, writeOwnerRef,
  } = params

  const lastLoadedRef = useRef<string>("")
  const fileContentRef = useRef(fileContent)
  const selectedFileRef = useRef<string | null>(selectedFile)
  const chapterToolbarRef = useRef<HTMLDivElement | null>(null)
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    fileContentRef.current = fileContent
  }, [fileContent])

  const { awaitLoadingGuardCommit, releaseOwnAdoption } = useAdoptionLeaseControls(params)

  const setTitleInput = useCallback((draft: string, editing: boolean, userIntent = false, nextDirty?: boolean) => {
    const path = useWikiStore.getState().selectedFile
    const prev = chapterTitleInputRef.current
    const dirty = editing ? (nextDirty ?? (prev.path === path ? prev.dirty : false)) : false
    chapterTitleInputRef.current = { path, draft, editing, dirty, revision: prev.revision + (userIntent ? 1 : 0) }
    setChapterTitleDraft(draft)
    setChapterTitleEditing(editing)
    if (userIntent && committedInputPathRef.current === path) {
      syncTitleInputWithRecovery({ path, draft, editing, adoptionStartsRef, recoveredInputRef, writeCoordinator })
    }
  }, [adoptionStartsRef, chapterTitleInputRef, committedInputPathRef, recoveredInputRef, setChapterTitleDraft, setChapterTitleEditing, writeCoordinator])

  const restoreRecovery = useCallback((entry: ChapterWriteRecovery) => {
    const current = useWikiStore.getState().selectedFile
    if (!mountedRef.current || current === null || normalizePath(current) !== normalizePath(entry.path)) return
    const buffer = entry.buffer ?? fileContentRef.current
    const restoredHeader = isChapterPath(current) && getFileCategory(current) === "markdown"
      ? getCachedChapterEditorHeader(buffer, i18n?.language ?? "zh-CN")
      : null
    const restoredDisplayTitle = restoredHeader ? restoredHeader.heading || getChapterTitleFromPath(current) : ""
    fileContentRef.current = buffer
    recoveredInputRef.current = { ...entry, buffer }
    if (!loadedPathSeqRef.current || normalizePath(loadedPathSeqRef.current.path) !== normalizePath(current)) {
      loadedPathSeqRef.current = { path: current, seq: writeCoordinator.currentSequence() }
    }
    setFileContent(buffer, current)
    setTitleInput(entry.titleDraft, entry.titleEditing, false, entry.titleEditing && entry.titleDraft !== restoredDisplayTitle)
    setLoadedFilePath(current)
    setSaveStatus(entry.message ?? (entry.adoptionCommitted
      ? LIFECYCLE_MESSAGES.adoptionCommittedFallback
      : LIFECYCLE_MESSAGES.adoptionUnconfirmedFallback))
  }, [loadedPathSeqRef, mountedRef, recoveredInputRef, setFileContent, setLoadedFilePath, setSaveStatus, setTitleInput, writeCoordinator])

  const { diskConflict, guard: diskGuard } = useDiskConflictGuard(selectedFile, selectedFileRef, mountedRef)
  useEffect(() => {
    return subscribeExternalFileAutoRefresh((path, content) => {
      if (!mountedRef.current || selectedFileRef.current === null) return
      if (normalizePath(selectedFileRef.current) !== normalizePath(path)) return
      lastLoadedRef.current = content
      fileContentRef.current = content
      diskGuard.recordBaseline(path, content)
      diskGuard.clearDiskConflictForPath(path)
    })
  }, [diskGuard, mountedRef])
  const handleFileLoaded = useCallback((path: string | null) => {
    if (path) diskGuard.recordBaseline(path, lastLoadedRef.current)
    setLoadedFilePath(path)
  }, [diskGuard, setLoadedFilePath])

  const inFlightSaveRef = useRef<InFlightSaveRecord | null>(null)
  const retainUnsavedRecovery = useRetainUnsavedRecovery(params)
  const commitChapter = useCommitChapter(params, selectedFileRef, lastLoadedRef, fileContentRef, diskGuard)
  const commitPlainMarkdown = useCommitPlainMarkdown(params, lastLoadedRef, diskGuard)
  const scheduleSave = useChapterDebouncedSave(
    params,
    lastLoadedRef,
    selectedFileRef,
    diskGuard,
    inFlightSaveRef,
    retainUnsavedRecovery,
  )
  const { flushChapterBeforeLeave, handleSave } = useChapterSaveCallbacks(
    params,
    commitChapter,
    commitPlainMarkdown,
    scheduleSave,
    { lastLoadedRef, fileContentRef, inFlightSaveRef },
    retainUnsavedRecovery,
  )
  const { diskConflictResolving, resolveDiskConflictKeepLocal, resolveDiskConflictReloadDisk } = useDiskConflictResolvers({
    diskGuard, commitChapter, commitPlainMarkdown, fileContentRef, lastLoadedRef, loadedPathSeqRef, mountedRef,
    observedSeqFor: params.observedSeqFor, saveTimerRef, selectedFileRef, setFileContent, setSaveStatus,
    bumpDataVersion: params.bumpDataVersion, t: params.t, writeCoordinator,
  })

  const flushChapterRef = useRef(flushChapterBeforeLeave)
  useEffect(() => {
    flushChapterRef.current = flushChapterBeforeLeave
  }, [flushChapterBeforeLeave])

  const localRefs = { lastLoadedRef, fileContentRef, selectedFileRef, flushChapterRef }
  useChapterCoordinatorSubscription(params, selectedFileRef, restoreRecovery)
  useChapterFileLoader(
    { ...params, setLoadedFilePath: handleFileLoaded },
    localRefs,
    LIFECYCLE_MESSAGES,
    setTitleInput,
    restoreRecovery,
    releaseOwnAdoption,
  )
  useChapterLifecycleGuards(params, localRefs, releaseOwnAdoption)

  const writeGate = useMemo<PreviewPanelWriteGate>(() => buildPreviewPanelWriteGate({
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
  }), [adoptionLeaseRef, adoptionStartsRef, awaitLoadingGuardCommit, chapterTitleInputRef, committedInputPathRef, handleSave, mountedRef, releaseOwnAdoption, restoreRecovery, saveTimerRef, setLoadedFilePath, writeCoordinator, writeOwnerRef])

  return {
    lastLoadedRef,
    fileContentRef,
    selectedFileRef,
    chapterToolbarRef,
    titleMeasureRef,
    setTitleInput,
    restoreRecovery,
    commitChapter,
    handleSave,
    writeGate,
    diskConflict,
    diskConflictResolving,
    resolveDiskConflictKeepLocal,
    resolveDiskConflictReloadDisk,
  }
}
