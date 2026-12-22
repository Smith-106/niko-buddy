import { useCallback, useEffect, useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import i18n from "@/i18n"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { writeFileAtomic } from "@/commands/fs"
import { getFileCategory } from "@/lib/file-types"
import { normalizePath } from "@/lib/path-utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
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
  syncTitleInputWithRecovery,
  useChapterCoordinatorSubscription,
  useChapterDebouncedSave,
  useChapterFileLoader,
  useChapterLifecycleGuards,
  type ChapterLifecycleMessages,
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
  setFileContent: (content: string) => void
  setFileTree: WikiState["setFileTree"]
  setLoadedFilePath: (path: string | null) => void
  setRecoveryReloadToken: Dispatch<SetStateAction<number>>
  setSaveStatus: Dispatch<SetStateAction<string>>
  setSelectionTransformOpen: Dispatch<SetStateAction<boolean>>
  setShowCognition: Dispatch<SetStateAction<boolean>>
  setShowPersona: Dispatch<SetStateAction<boolean>>
  showCognition: boolean
  showPersona: boolean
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

/** 唯一实际正文写入入口 hook。 */
function useCommitChapter(
  params: UsePreviewChapterLifecycleParams,
  selectedFileRef: RefObject<string | null>,
  lastLoadedRef: RefObject<string>,
  fileContentRef: RefObject<string>,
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
    options?: { verifyAfterWrite?: (targetPath: string, markdown: string) => Promise<void> },
  ): Promise<ChapterCommitOutcome> => {
    if (selectedFileRef.current === null || normalizePath(selectedFileRef.current) === normalizePath(path)) {
      clearPendingSaveTimer(saveTimerRef)
    }
    const normalized = getCachedNormalizedChapterWriting(markdown)
    const targetPath = await getCanonicalChapterPath(path, normalized, getCachedChapterNumberFromMarkdown(normalized))
    let deleteIssued = false
    const admission = writeCoordinator.admitMutation(intent, [path, targetPath], async () => {
      await writeFileAtomic(targetPath, normalized)
      void syncWikiFtsAfterWrite(project?.path, [targetPath])
      if (options?.verifyAfterWrite) await options.verifyAfterWrite(targetPath, normalized)
      const isRelocation = normalizePath(targetPath) !== normalizePath(path)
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
        setFileContent(normalized)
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
  }, [bumpDataVersion, chapterTitleInputRef, clearFinalChapterSaveForPath, committedInputPathRef, fileContentRef, lastLoadedRef, loadedPathSeqRef, mountedRef, project, recoveredInputRef, saveTimerRef, selectedFileRef, setFileContent, setFileTree, setLoadedFilePath, setSaveStatus, writeCoordinator])
}

/** 封装离开前刷盘与编辑器保存回调（保留既有覆盖率守卫）。 */
function useChapterSaveCallbacks(
  params: UsePreviewChapterLifecycleParams,
  commitChapter: ReturnType<typeof useCommitChapter>,
  scheduleSave: (path: string, persistedMarkdown: string, observedSeq?: number) => void,
  lastLoadedRef: RefObject<string>,
  fileContentRef: RefObject<string>,
) {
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

  const flushChapterBeforeLeave = useCallback(async (path: string | null, markdown: string) => {
    /* v8 ignore next -- lifecycle guard: ignore non-chapter paths on preview cleanup */
    if (!path || !isChapterPath(path)) return
    clearPendingSaveTimer(saveTimerRef)
    const observedSeq = observedSeqFor(path)
    if (writeCoordinator.wasRelocatedSince(path, observedSeq)) return
    if (finalChapterSave?.saving && finalChapterSave.filePath === path) return
    if (writeCoordinator.peekRecovery(path)
      && (recoveredInputRef.current?.path === normalizePath(path) || loadedFilePathRef.current !== path)) return
    if (markdown === lastLoadedRef.current) return
    const intent = writeCoordinator.captureIntent("leave-flush", path, observedSeq)
    const outcome = await commitChapter(intent, path, markdown)
    if (outcome.status === "failed") {
      if (outcome.error instanceof ChapterAdoptionUnavailableError && outcome.error.reason === "relocated") return
      console.error(LIFECYCLE_MESSAGES.leaveFlushFailedPrefix, outcome.error)
    }
  }, [commitChapter, finalChapterSave, lastLoadedRef, loadedFilePathRef, observedSeqFor, recoveredInputRef, saveTimerRef, writeCoordinator])

  const handleSave = useCallback((markdown: string, explicitSave = false) => {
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
    setFileContent(markdown)
    fileContentRef.current = markdown
    for (const [lease, record] of adoptionStartsRef.current) {
      if (record.snapshot?.path === selectedFile && !record.handedOff) {
        record.snapshot.buffer = markdown
        const entry = writeCoordinator.recoveryForAdoption(lease)
        if (entry) writeCoordinator.retainRecovery({ ...entry, buffer: markdown })
      }
    }
    if (writeCoordinator.isFenced(selectedFile)) return
    if (persistedMarkdown === lastLoadedRef.current && !explicitSave) return
    if (recovery) {
      writeCoordinator.retainRecovery({ ...recovery, buffer: markdown, adoptionCommitted: false })
      recoveredInputRef.current = null
    }
    scheduleSave(selectedFile, persistedMarkdown, observedSeq)
  }, [adoptionStartsRef, committedInputPathRef, fileContentRef, lastLoadedRef, mountedRef, observedSeqFor, recoveredInputRef, saveTimerRef, scheduleSave, selectedFile, setFileContent, writeCoordinator])

  return { flushChapterBeforeLeave, handleSave }
}

/** 预览区章节生命周期编排 hook：统一管理装载、防抖保存、离开刷盘、恢复与采纳写入门。 */
export function usePreviewChapterLifecycle(params: UsePreviewChapterLifecycleParams) {
  const {
    adoptionLeaseRef,
    adoptionStartsRef,
    chapterTitleInputRef,
    committedInputPathRef,
    fileContent,
    loadedPathSeqRef,
    loadingGuardWaitersRef,
    mountedRef,
    recoveredInputRef,
    saveTimerRef,
    selectedFile,
    setChapterTitleDraft,
    setChapterTitleEditing,
    setFileContent,
    setLoadedFilePath,
    setSaveStatus,
    writeCoordinator,
    writeOwnerRef,
  } = params

  const lastLoadedRef = useRef<string>("")
  const fileContentRef = useRef(fileContent)
  const selectedFileRef = useRef<string | null>(selectedFile)
  const chapterToolbarRef = useRef<HTMLDivElement | null>(null)
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    fileContentRef.current = fileContent
  }, [fileContent])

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
    setFileContent(buffer)
    setTitleInput(entry.titleDraft, entry.titleEditing, false, entry.titleEditing && entry.titleDraft !== restoredDisplayTitle)
    setLoadedFilePath(current)
    setSaveStatus(entry.message ?? (entry.adoptionCommitted
      ? LIFECYCLE_MESSAGES.adoptionCommittedFallback
      : LIFECYCLE_MESSAGES.adoptionUnconfirmedFallback))
  }, [loadedPathSeqRef, mountedRef, recoveredInputRef, setFileContent, setLoadedFilePath, setSaveStatus, setTitleInput, writeCoordinator])

  const commitChapter = useCommitChapter(params, selectedFileRef, lastLoadedRef, fileContentRef)
  const scheduleSave = useChapterDebouncedSave(params, lastLoadedRef, selectedFileRef)
  const { flushChapterBeforeLeave, handleSave } = useChapterSaveCallbacks(params, commitChapter, scheduleSave, lastLoadedRef, fileContentRef)

  const flushChapterRef = useRef(flushChapterBeforeLeave)
  useEffect(() => {
    flushChapterRef.current = flushChapterBeforeLeave
  }, [flushChapterBeforeLeave])

  const localRefs = { lastLoadedRef, fileContentRef, selectedFileRef, flushChapterRef }
  useChapterCoordinatorSubscription(params, selectedFileRef, restoreRecovery)
  useChapterFileLoader(params, localRefs, LIFECYCLE_MESSAGES, setTitleInput, restoreRecovery, releaseOwnAdoption)
  useChapterLifecycleGuards(params, localRefs, releaseOwnAdoption)

  const writeGate = useMemo<PreviewPanelWriteGate>(() => buildPreviewPanelWriteGate({
    adoptionLeaseRef,
    adoptionStartsRef,
    awaitLoadingGuardCommit,
    chapterTitleInputRef,
    committedInputPathRef,
    fileContentRef,
    mountedRef,
    releaseOwnAdoption,
    restoreRecovery,
    saveTimerRef,
    selectedFileRef,
    setLoadedFilePath,
    writeCoordinator,
    writeOwnerRef,
  }), [adoptionLeaseRef, adoptionStartsRef, awaitLoadingGuardCommit, chapterTitleInputRef, committedInputPathRef, mountedRef, releaseOwnAdoption, restoreRecovery, saveTimerRef, setLoadedFilePath, writeCoordinator, writeOwnerRef])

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
  }
}
