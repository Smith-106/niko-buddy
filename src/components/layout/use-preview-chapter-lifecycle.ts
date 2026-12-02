import { useCallback, useEffect, useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { getFileCategory, isBinary } from "@/lib/file-types"
import { formatOperationError } from "@/lib/format-operation-error"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import {
  ChapterAdoptionUnavailableError,
  extractChapterNumberFromMarkdown,
  getCanonicalChapterPath,
  getChapterTitleFromPath,
  getChapterWriteCoordinator,
  isChapterPath,
  normalizeChapterWriting,
  settleChapterAdoptionRecoveryAfterRead,
  settleChapterRecoveryBodyWrite,
  type ChapterAdoptionLease,
  type ChapterTargetRelocation,
  type ChapterWriteFenceRefusal,
  type ChapterWriteIntent,
  type ChapterWriteRecovery,
} from "./preview-panel-helpers"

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
 *
 * 采纳是盘上正文的权威写入：编辑区在这之前排队的防抖写盘、已经派发的
 * `write_file_atomic` 都必须先落定，否则旧缓冲可能在采纳之后落盘、把刚采纳的正文覆盖回去
 * （`fs.rs` 的临时文件 + fsync + rename 不提供写者之间的次序保证）。
 * 本门只管「同一个路径」这一件事：等的是该目标已准入 mutation 的整条 FIFO 尾链（不是单槽最后一笔），
 * 不做全局写队列、不新增状态权威。
 */
export interface PreviewPanelWriteGate {
  /** 正式采纳写入之前调用：同路径则让出编辑区并等全部在途写盘落定。 */
  begin(targetPath: string, owner?: object): Promise<PreviewPanelAdoptionStart>
  /**
   * 采纳没有确认落盘（accept 抛错等）：按归属释放 lease 并恢复可编辑输入。
   * 不自动把旧缓冲回写正式文件 —— throw 不证明此前零 I/O；新的一次用户保存/编辑意图才恢复写路径。
   */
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

export function usePreviewChapterLifecycle(params: UsePreviewChapterLifecycleParams) {
  const {
    adoptionLeaseRef,
    adoptionRefreshPath,
    adoptionRefreshToken,
    adoptionRefreshTokenRef,
    adoptionStartsRef,
    bumpDataVersion,
    chapterTitleInputRef,
    clearFinalChapterSaveForPath,
    committedInputPathRef,
    deAiAbortRef,
    deAiGenerationRef,
    fileContent,
    finalChapterSave,
    loadGenerationRef,
    loadedFilePathRef,
    loadedPathSeqRef,
    loadingGuardWaitersRef,
    mountedRef,
    observedSeqFor,
    project,
    recoveredInputRef,
    recoveryReloadToken,
    saveTimerRef,
    selectedFile,
    setChapterTitleDraft,
    setChapterTitleEditing,
    setDeAiPreviewOpen,
    setDeAiProcessing,
    setFileContent,
    setFileTree,
    setLoadedFilePath,
    setRecoveryReloadToken,
    setSaveStatus,
    setSelectionTransformOpen,
    setShowCognition,
    setShowPersona,
    showCognition,
    showPersona,
    t,
    tRef,
    writeCoordinator,
    writeOwnerRef,
  } = params

  // Snapshot of what was most recently loaded from disk. Milkdown re-emits
  // `markdownUpdated` on initial parse (before the user types anything),
  // which used to trigger an auto-save that could write back a placeholder
  // marker if read_file had returned one for a missing/locked file. We
  // skip save when the incoming markdown equals the last-loaded content.
  const lastLoadedRef = useRef<string>("")
  const fileContentRef = useRef(fileContent)
  const selectedFileRef = useRef<string | null>(selectedFile)
  const chapterToolbarRef = useRef<HTMLDivElement | null>(null)
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    fileContentRef.current = fileContent
  }, [fileContent])

  /** 等装载守卫真正提交到 DOM。已经在加载态/无编辑器 ⇒ 无需等待。 */
  const awaitLoadingGuardCommit = useCallback((expectedPath: string) => {
    if (committedInputPathRef.current !== expectedPath) return Promise.resolve()
    return new Promise<void>((resolve) => {
      loadingGuardWaitersRef.current.push({ path: expectedPath, resolve })
    })
  }, [committedInputPathRef, loadingGuardWaitersRef])

  /** 按归属释放本实例的采纳 lease（旧 cleanup / 旧结果不得释放新 lease）。 */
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
    const dirty = editing
      ? (nextDirty ?? (prev.path === path ? prev.dirty : false))
      : false
    chapterTitleInputRef.current = {
      path,
      draft,
      editing,
      dirty,
      revision: prev.revision + (userIntent ? 1 : 0),
    }
    setChapterTitleDraft(draft)
    setChapterTitleEditing(editing)
    if (userIntent && committedInputPathRef.current === path) {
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
  }, [adoptionStartsRef, chapterTitleInputRef, committedInputPathRef, recoveredInputRef, setChapterTitleDraft, setChapterTitleEditing, writeCoordinator])

  const restoreRecovery = useCallback((entry: ChapterWriteRecovery) => {
    const current = useWikiStore.getState().selectedFile
    if (!mountedRef.current || current === null || normalizePath(current) !== normalizePath(entry.path)) return
    const buffer = entry.buffer ?? fileContentRef.current
    const restoredHeader = isChapterPath(current) && getFileCategory(current) === "markdown"
      ? buildChapterEditorHeader(buffer)
      : null
    const restoredDisplayTitle = restoredHeader
      ? restoredHeader.heading || getChapterTitleFromPath(current)
      : ""
    // 先同步本路径 refs，再放回真实 UI。恢复仍是 dirty，不伪报 saved；自动 flush 挂起。
    fileContentRef.current = buffer
    recoveredInputRef.current = { ...entry, buffer }
    if (!loadedPathSeqRef.current || normalizePath(loadedPathSeqRef.current.path) !== normalizePath(current)) {
      loadedPathSeqRef.current = { path: current, seq: writeCoordinator.currentSequence() }
    }
    setFileContent(buffer)
    setTitleInput(entry.titleDraft, entry.titleEditing, false, entry.titleEditing && entry.titleDraft !== restoredDisplayTitle)
    setLoadedFilePath(current)
    setSaveStatus(entry.message ?? (entry.adoptionCommitted
      ? "采纳已落盘但读回未完成：已接回未存输入，正文未被自动回写，请检查后重新编辑或保存。"
      : "采纳未确认落盘：已接回未存输入，正文未被自动回写，请检查后重新编辑或保存。"))
  }, [loadedPathSeqRef, mountedRef, recoveredInputRef, setFileContent, setLoadedFilePath, setSaveStatus, setTitleInput, writeCoordinator])


  /**
   * 唯一实际正文写入入口。
   *
   * 1) 先解析受影响路径组（只读解析，不占 I/O 尾链，也不阻断采纳）；
   * 2) 以「同一同步段登记整组前驱 + 同一个新 barrier」的方式准入；
   * 3) write / delete / 重指选中项 与提交后 refs/可见内容同步全在这一个许可内，不再嵌套排自己的尾链。
   * 调用方必须在任何 await 之前用 captureIntent 捕获意图。
   */
  const commitChapter = useCallback(async (
    intent: ChapterWriteIntent,
    path: string,
    markdown: string,
    options?: { verifyAfterWrite?: (targetPath: string, markdown: string) => Promise<void> },
  ): Promise<ChapterCommitOutcome> => {
    if (saveTimerRef.current
      && (selectedFileRef.current === null || normalizePath(selectedFileRef.current) === normalizePath(path))) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const normalized = normalizeChapterWriting(markdown)
    const chapterNumber = extractChapterNumberFromMarkdown(normalized)
    const targetPath = await getCanonicalChapterPath(path, normalized, chapterNumber)
    let deleteIssued = false
    const admission = writeCoordinator.admitMutation(intent, [path, targetPath], async () => {
      await writeFileAtomic(targetPath, normalized)
      // 终稿补偿重写属于同一个有效许可，不能作为绕过协议的第二处直接写。
      if (options?.verifyAfterWrite) await options.verifyAfterWrite(targetPath, normalized)
      const isRelocation = normalizePath(targetPath) !== normalizePath(path)
      if (isRelocation) {
        const deletion = deleteFile(path)
        deleteIssued = true
        // 已验证的新文件 + 旧路径删除真正成功后：才登记迁移事实（仅成功删除使旧路径退役），
        // 不把 confirmed 目标静默改指；deleteIssued 仍负责失败上报。
        await deletion
        writeCoordinator.noteRelocation(intent, path, targetPath)
        const currentSelected = useWikiStore.getState().selectedFile
        if (currentSelected !== null && normalizePath(currentSelected) === normalizePath(path)) {
          selectedFileRef.current = targetPath
          lastLoadedRef.current = normalized
          fileContentRef.current = normalized
          chapterTitleInputRef.current = { ...chapterTitleInputRef.current, path: targetPath }
          loadedPathSeqRef.current = { path: targetPath, seq: writeCoordinator.currentSequence() }
          if (!writeCoordinator.isFenced(path) && !writeCoordinator.isFenced(targetPath)) {
            committedInputPathRef.current = targetPath
            setLoadedFilePath(targetPath)
          }
          setFileContent(normalized)
          useWikiStore.getState().setSelectedFile(targetPath)
        }
        if (project) {
          try {
            const tree = await listDirectory(normalizePath(project.path))
            setFileTree(tree)
          } catch (error) {
            console.warn("章节目录刷新失败:", toErrorMessage(error))
          }
        }
      }

      const latestSelected = useWikiStore.getState().selectedFile
      if (intent.kind !== "final-save") {
        clearFinalChapterSaveForPath?.(path)
        if (isRelocation) clearFinalChapterSaveForPath?.(targetPath)
      }
      if (latestSelected !== null && normalizePath(latestSelected) === normalizePath(targetPath)) {
        // canonical 重指同时迁移输入路径快照；异目标采纳 token 不负责重载它。
        fileContentRef.current = normalized
        lastLoadedRef.current = normalized
        chapterTitleInputRef.current = { ...chapterTitleInputRef.current, path: targetPath }
        loadedPathSeqRef.current = { path: targetPath, seq: writeCoordinator.currentSequence() }
        setFileContent(normalized)
        if (mountedRef.current && intent.kind !== "final-save") setSaveStatus("")
        // 已准入的旧 I/O 可以落定，但不能重开正在等待采纳的旧输入。
        if (!writeCoordinator.isFenced(path) && !writeCoordinator.isFenced(targetPath)) setLoadedFilePath(targetPath)
      }

      settleChapterRecoveryBodyWrite(writeCoordinator, intent, targetPath, normalized)
      bumpDataVersion()
    })
    if (admission.kind === "fenced") return { status: "fenced", refusals: admission.refusals }
    // 新的显式标题/终稿保存已真正准入，才消费恢复输入；迟到的旧意图不能清它。
    if (intent.kind === "title" || intent.kind === "final-save") {
      writeCoordinator.dropRecovery(path)
      if (recoveredInputRef.current?.path === normalizePath(path)) recoveredInputRef.current = null
    }
    try {
      await admission.result
    } catch (error) {
      // barrier 只负责释放继续，业务错误必须如实回到调用方。
      return { status: "failed", error, recoveryPath: deleteIssued ? targetPath : path }
    }
    return { status: "committed", targetPath, markdown: normalized, stillCurrent: admission.isCurrent() }
  }, [bumpDataVersion, chapterTitleInputRef, clearFinalChapterSaveForPath, committedInputPathRef, loadedPathSeqRef, mountedRef, project, recoveredInputRef, saveTimerRef, setFileContent, setFileTree, setLoadedFilePath, setSaveStatus, writeCoordinator])

  const flushChapterBeforeLeave = useCallback(async (path: string | null, markdown: string) => {
    /* v8 ignore next */
    if (!path || !isChapterPath(path)) return
    // 先处理未派发的 timer：早退分支不得把待写盘留在那里（否则栅栏解除后旧缓冲还会落盘）。
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const observedSeq = observedSeqFor(path)
    if (writeCoordinator.wasRelocatedSince(path, observedSeq)) return
    if (finalChapterSave?.saving && finalChapterSave.filePath === path) return
    // 失败/取消恢复不是新的保存意图；pagehide、切章、卸载都不能自动覆盖盘上事实。
    if (writeCoordinator.peekRecovery(path)
      && (recoveredInputRef.current?.path === normalizePath(path) || loadedFilePathRef.current !== path)) return
    if (markdown === lastLoadedRef.current) return
    // 离开 flush 也是真实写入意图：捕获后才准入；被采纳栅栏拒就静默放弃这份旧缓冲。
    const intent = writeCoordinator.captureIntent("leave-flush", path, observedSeq)
    const outcome = await commitChapter(intent, path, markdown)
    if (outcome.status === "failed") {
      if (outcome.error instanceof ChapterAdoptionUnavailableError && outcome.error.reason === "relocated") return
      console.error("切换章节前同步文件失败:", outcome.error)
    }
  }, [commitChapter, finalChapterSave, loadedFilePathRef, observedSeqFor, recoveredInputRef, saveTimerRef, writeCoordinator])

  // 装载 effect 只用 [选中路径, 采纳令牌] 作为重跑依据：把 flush 放进 ref，避免
  // 「其它状态（如终稿保存阶段）变化 → 重跑 effect → 重读磁盘 → 冲掉未存正文」。
  const flushChapterRef = useRef(flushChapterBeforeLeave)
  useEffect(() => {
    flushChapterRef.current = flushChapterBeforeLeave
  }, [flushChapterBeforeLeave])

  // ui-audit-20261016 P1-02（W-02）：角色认知 / 多视角点评是 absolute inset-0 的
  // 全屏遮罩，旧版除了面板自己的关闭钮没有任何退路（无 Esc、无遮罩点击）。
  // 这里统一接管 Esc：先关上层（人格点评），再关认知面板。
  useEffect(() => {
    if (!showCognition && !showPersona) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.stopPropagation()
      if (showPersona) {
        setShowPersona(false)
        return
      }
      setShowCognition(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [setShowCognition, setShowPersona, showCognition, showPersona])

  useEffect(() => {
    if (!selectedFile) return
    // 两个既有挂载点的真正消费者：新实例接手在途 lease，恢复只装回正确路径的 UI。
    return writeCoordinator.subscribe(selectedFile, (event) => {
      if (event === "relocation") {
        if (saveTimerRef.current
          && selectedFileRef.current !== null
          && normalizePath(selectedFileRef.current) === normalizePath(selectedFile)) {
          clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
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
          // 成功后移交的观察仍须先读盘，不以旧快照重新开放输入窗口。
          setRecoveryReloadToken((token) => token + 1)
        } else restoreRecovery(recovery)
      } else if (event === "release" && !recovery && loadedFilePathRef.current !== selectedFile) {
        // 没有旧输入的装载也可能被 lease 作废；失败释放后恢复同一条真实读路径。
        setRecoveryReloadToken((token) => token + 1)
      }
    })
  }, [adoptionLeaseRef, adoptionStartsRef, committedInputPathRef, loadGenerationRef, loadedFilePathRef, mountedRef, restoreRecovery, saveTimerRef, selectedFile, setLoadedFilePath, setRecoveryReloadToken, writeCoordinator])

  useEffect(() => {
    let cancelled = false
    let reloadLease: ChapterAdoptionLease | null = null
    const generation = ++loadGenerationRef.current
    const isCurrentRead = () => !cancelled && mountedRef.current && loadGenerationRef.current === generation
      && useWikiStore.getState().selectedFile === selectedFile
    const cancelRead = () => {
      cancelled = true
      // 选章/卸载只结束观察；已发出的读和新观察者的读都落定后才能释放同一 lease。
      if (reloadLease) writeCoordinator.releaseAdoption(reloadLease)
    }
    const previousFile = selectedFileRef.current
    const previousContent = fileContentRef.current
    const prevObserved = previousFile ? observedSeqFor(previousFile) : undefined
    // G2-NATIVE-F1：令牌变化 + 令牌指认当前文件 + 选中路径未变 ⇒ 同一份文件刚被采纳写回
    // （权威正文已落盘）。这时必须重新读盘，且不能把采纳前的旧缓冲 flush 回正式章。
    const adoptionRefreshRequested = adoptionRefreshToken !== adoptionRefreshTokenRef.current
    adoptionRefreshTokenRef.current = adoptionRefreshToken
    const adoptionSameFileRefresh = adoptionRefreshRequested
      && previousFile !== null
      && previousFile === selectedFile
      && normalizePath(adoptionRefreshPath) === normalizePath(selectedFile)
    if (adoptionRefreshRequested && !adoptionSameFileRefresh) {
      // 令牌异目标/选章已变：只终结该目标的观察，当前输入不重载。
      releaseOwnAdoption(adoptionRefreshPath)
      if (previousFile === selectedFile) return cancelRead
    }
    const previousRelocated = Boolean(
      previousFile && isChapterPath(previousFile) && writeCoordinator.wasRelocatedSince(previousFile, prevObserved),
    )
    if (adoptionSameFileRefresh) {
      // 采纳写入是权威：作废本文件排队的旧缓冲防抖写盘，并复用既有装载守卫
      // （loadedFilePath !== selectedFile 只渲染加载态）把旧缓冲区卸载 —— 重载窗口内不存在
      // 可接受输入的旧编辑器，所以不会出现「窗口内补的一笔被静默丢弃」。
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      setLoadedFilePath(null)
    } else if (previousFile && previousFile !== selectedFile && isChapterPath(previousFile)) {
      if (previousRelocated) {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
        }
      } else {
        void flushChapterRef.current(previousFile, previousContent)
      }
    }
    selectedFileRef.current = selectedFile
    if (previousFile !== selectedFile) {
      const pendingTitle = chapterTitleInputRef.current
      if (previousFile && isChapterPath(previousFile) && pendingTitle.path === previousFile
        && pendingTitle.editing && pendingTitle.dirty && !previousRelocated
        && !writeCoordinator.peekRecovery(previousFile)) {
        writeCoordinator.retainRecovery({
          path: previousFile,
          buffer: previousContent !== lastLoadedRef.current ? previousContent : undefined,
          titleDraft: pendingTitle.draft,
          titleEditing: true,
          message: "未提交的章节输入已保留，请检查后继续编辑或保存。",
        })
      }
      recoveredInputRef.current = null
      // 旧章输入留在原归属；新章标题不能继承旧章的 editing/draft 状态。
      setTitleInput("", false, false, false)
    }
    setSelectionTransformOpen(false)
    setDeAiPreviewOpen(false)
    // RV-004: 切章同样作废在途单章流（否则旧章的流落定后会重开对话框/覆写候选）
    deAiGenerationRef.current += 1
    deAiAbortRef.current?.abort()
    deAiAbortRef.current = null
    setDeAiProcessing(false)
    if (!adoptionSameFileRefresh) setLoadedFilePath(null)

    if (!selectedFile) {
      loadedPathSeqRef.current = null
      setFileContent("")
      fileContentRef.current = ""
      lastLoadedRef.current = ""
      setSaveStatus("")
      return () => {
        cancelled = true
      }
    }

    const category = getFileCategory(selectedFile)

    if (isBinary(category)) {
      loadedPathSeqRef.current = { path: selectedFile, seq: writeCoordinator.currentSequence() }
      setFileContent("")
      fileContentRef.current = ""
      lastLoadedRef.current = ""
      setSaveStatus("")
      setLoadedFilePath(selectedFile)
      return () => {
        cancelled = true
      }
    }

    if (!adoptionSameFileRefresh) {
      setFileContent("")
      fileContentRef.current = ""
      lastLoadedRef.current = ""
      setSaveStatus("")
    }

    const load = async () => {
      const observedLease = writeCoordinator.leaseOf(selectedFile)
      // 新挂载/回到同章先接住真实采纳寿命；普通切章不是迁移，也不取消已准入 accept。
      // 同路径成功令牌本身已确认落盘，兼容未注入写入门的旧调用方。
      if (observedLease && !adoptionSameFileRefresh) await writeCoordinator.adoptionSettled(observedLease)
      await writeCoordinator.tailOf(selectedFile)
      if (!isCurrentRead()) return
      reloadLease = writeCoordinator.leaseOf(selectedFile)
      const install = async () => {
        const readSeq = writeCoordinator.currentSequence()
        let content = ""
        let errorMessage = ""
        try {
          content = await readFile(selectedFile)
        } catch (error) {
          errorMessage = formatOperationError(tRef.current, error)
        }
        if (!isCurrentRead()) return
        // 盘上事实先同步 refs/路径快照；恢复输入仍是 dirty，绝不把错误文本当正文。
        fileContentRef.current = content
        lastLoadedRef.current = content
        loadedPathSeqRef.current = { path: selectedFile, seq: readSeq }
        setFileContent(content)
        setSaveStatus(errorMessage)
        setLoadedFilePath(selectedFile)
        // 旧默认门的成功令牌也须消费它自己的快照，不能确认新调用方的 lease。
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
            ? { ...recovery, message: `${errorMessage}；已保留未存输入，请检查后重新编辑或保存。` }
            : recovery
          // 释放通知/新挂载也要保留本次读失败回执，不能把它覆盖为泛化恢复提示。
          if (errorMessage) writeCoordinator.retainRecovery(pending)
          restoreRecovery(pending)
        }
        if (reloadLease) releaseOwnAdoption(selectedFile, reloadLease)
      }
      if (reloadLease) await writeCoordinator.runAdoptionReload(reloadLease, install)
      else await install()
    }
    void load().catch((error: unknown) => {
      if (isCurrentRead()) setSaveStatus(formatOperationError(tRef.current, error))
    })
    return cancelRead
  }, [adoptionRefreshPath, adoptionRefreshToken, adoptionRefreshTokenRef, chapterTitleInputRef, deAiAbortRef, deAiGenerationRef, loadGenerationRef, loadedPathSeqRef, mountedRef, observedSeqFor, recoveredInputRef, releaseOwnAdoption, recoveryReloadToken, restoreRecovery, saveTimerRef, selectedFile, setDeAiPreviewOpen, setDeAiProcessing, setFileContent, setLoadedFilePath, setSaveStatus, setSelectionTransformOpen, setTitleInput, tRef, writeCoordinator, writeOwnerRef])

  // 真正的卸载清理：依赖必须为空。若挂在 [flushChapterBeforeLeave] 上，任何让该回调换新
  // （例如终稿保存阶段变化）都会把“依赖变化”当成卸载，从而在终稿写入期间意外 flush 脏缓冲。
  useEffect(() => {
    const adoptionStarts = adoptionStartsRef.current
    const writeOwner = writeOwnerRef.current
    return () => {
      const currentFile = selectedFileRef.current
      if (currentFile && isChapterPath(currentFile)) {
        void flushChapterRef.current(currentFile, fileContentRef.current)
      }
      // 卸载不会再有任何渲染提交：把等待装载守卫的等待者释放掉，避免采纳侧永远挂着。
      const waiters = loadingGuardWaitersRef.current
      loadingGuardWaitersRef.current = []
      for (const waiter of waiters) waiter.resolve()
      // begin 已同步保留快照；不能在成功采纳消费快照后又用旧 cleanup 把旧正文加回来。
      // 先前准入 I/O 落定后才移交/释放准备态 lease；writing/read 则由协调器延后终结。
      for (const [lease, record] of adoptionStarts) {
        record.handedOff = true
        // 真正确认的调用方拥有 lease；布局卸载只终止本实例的输入观察。
        if (lease.owner === writeOwner) {
          void record.admittedTail.then(() => releaseOwnAdoption(undefined, lease))
        }
      }
    }
  }, [adoptionStartsRef, loadingGuardWaitersRef, releaseOwnAdoption, writeOwnerRef])

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    }
  }, [saveTimerRef])

  // S4-R2：标签页隐藏/窗口关闭前刷出待保存的章节（防 1s 防抖窗口内丢稿）。
  // kill-9 级崩溃仍由 writeFileAtomic 的 temp+fsync+rename 原子性兜底。
  useEffect(() => {
    const flush = () => {
      const currentFile = selectedFileRef.current
      if (currentFile && isChapterPath(currentFile)) {
        // 经 ref 取最新实现：监听只订阅一次，不随 flush 的依赖变化重建。
        void flushChapterRef.current(currentFile, fileContentRef.current)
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
  }, [])

  /**
   * 1s 防抖写盘：timer 真正准备派发时准入。
   * 被采纳栅栏拒就放弃这份旧缓冲（不写、也不把它标成已加载）；新的用户编辑会产生新意图。
   */
  const scheduleSave = useCallback((path: string, persistedMarkdown: string, observedSeq?: number) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const effectiveObservedSeq = observedSeq ?? observedSeqFor(path)
    if (writeCoordinator.wasRelocatedSince(path, effectiveObservedSeq)) return
    const intent = writeCoordinator.captureIntent("debounce-save", path, effectiveObservedSeq)
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      if (writeCoordinator.wasRelocatedSince(path, effectiveObservedSeq)) return
      const admission = writeCoordinator.admitMutation(intent, [path], async () => {
        await writeFileAtomic(path, persistedMarkdown)
        clearFinalChapterSaveForPath?.(path)
        // 只有「仍是当前文件」的写盘才能成为新的已加载快照：另一目标的后台写盘完成
        // 不得改写当前文件的 lastLoaded（否则当前脏输入会被当成已保存）。
        if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(path)) {
          lastLoadedRef.current = persistedMarkdown
          setSaveStatus("")
        }
        settleChapterRecoveryBodyWrite(writeCoordinator, intent, path, persistedMarkdown)
        bumpDataVersion()
      })
      if (admission.kind === "fenced") return
      void admission.result.catch((err) => {
        if (err instanceof ChapterAdoptionUnavailableError && err.reason === "relocated") return
        if (!mountedRef.current || selectedFileRef.current === null || normalizePath(selectedFileRef.current) !== normalizePath(path)) return
        // R4 共识（deepseek+glm；glm+qwen）: 写盘失败原先仅 console.error，用户以为已保存。
        setSaveStatus(formatOperationError(t, err))
      })
    }, 1000)
  }, [bumpDataVersion, clearFinalChapterSaveForPath, lastLoadedRef, mountedRef, observedSeqFor, saveTimerRef, selectedFileRef, setSaveStatus, t, writeCoordinator])

  const handleSave = useCallback(
    (markdown: string, explicitSave = false) => {
      /* v8 ignore next */
      if (!selectedFile || !mountedRef.current || useWikiStore.getState().selectedFile !== selectedFile
        || committedInputPathRef.current !== selectedFile) return
      const observedSeq = observedSeqFor(selectedFile)
      if (writeCoordinator.wasRelocatedSince(selectedFile, observedSeq)) {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
        }
        return
      }
      const persistedMarkdown = isChapterPath(selectedFile)
        ? normalizeChapterWriting(markdown)
        : markdown
      const recovery = writeCoordinator.peekRecovery(selectedFile)
      const recoveredBuffer = recovery?.buffer ?? recoveredInputRef.current?.buffer
      // 恢复后的初始 markdownUpdated 不是新的保存意图，不能回滚部分 I/O。
      if (recovery && recoveredBuffer !== undefined && !explicitSave
        && persistedMarkdown === normalizeChapterWriting(recoveredBuffer)) return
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
        // 新用户输入允许正常 timer/leave 写入；未提交标题仍保留在原恢复归属。
        writeCoordinator.retainRecovery({ ...recovery, buffer: markdown, adoptionCommitted: false })
        recoveredInputRef.current = null
      }
      scheduleSave(selectedFile, persistedMarkdown, observedSeq)
    },
    [adoptionStartsRef, committedInputPathRef, mountedRef, observedSeqFor, recoveredInputRef, saveTimerRef, scheduleSave, selectedFile, setFileContent, writeCoordinator]
  )

  const writeGate = useMemo<PreviewPanelWriteGate>(() => ({
    async begin(targetPath, owner = writeOwnerRef.current) {
      const current = selectedFileRef.current
      const isCurrentTarget = current !== null && normalizePath(current) === normalizePath(targetPath)
      // 先保留真实当前输入。旧 I/O 的提交后动作不能替换这份较新的正文/标题。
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
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
        }
        setLoadedFilePath(null)
        await awaitLoadingGuardCommit(current)
      }
      // DOM 关闭之前的真实输入仍可更新快照；关闭后不再接收旧编辑器事件。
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
      // begin 已同步保留归属；迁移只搬恢复输入，不把原确认改指向新路径。
      if (recovery) restoreRecovery(recovery)
    },
  }), [adoptionLeaseRef, adoptionStartsRef, awaitLoadingGuardCommit, chapterTitleInputRef, committedInputPathRef, fileContentRef, mountedRef, releaseOwnAdoption, restoreRecovery, saveTimerRef, selectedFileRef, setLoadedFilePath, writeCoordinator, writeOwnerRef])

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
