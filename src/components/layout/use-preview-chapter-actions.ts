import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useWikiStore, type FinalChapterSavePhase, type WikiState } from "@/stores/wiki-store"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { useReviewStore } from "@/stores/review-store"
import { readFile, writeFileAtomic } from "@/commands/fs"
import { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { formatOperationError } from "@/lib/format-operation-error"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { formatMemoryIngest, isFinalChapter, readBackMemoryIngest, resolveNovelModel, resolveReviewModel, startOutlineIngestTask, updateChapterStatus, verifyRebuildOutcome } from "@/lib/novel"
import type { VerifiedRebuildReceipt } from "@/lib/novel/chapter"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import { makeDefaultChapterTitle } from "@/lib/wiki-filename"
import {
  getChapterWriteCoordinator,
  isChapterPath,
  normalizeChapterWriting,
  updateChapterHeading,
  type ChapterWriteIntent,
  type ChapterWriteRecovery,
} from "./preview-panel-helpers"
import type { ChapterCommitOutcome } from "./use-preview-chapter-lifecycle"

export interface UsePreviewChapterActionsParams {
  bumpDataVersion: () => void
  canFormatWriting: boolean
  canIngestOutline: boolean
  chapterDisplayTitle: string
  chapterFrontmatter: Record<string, unknown> | null
  chapterHeader: ReturnType<typeof buildChapterEditorHeader> | null
  chapterNumber: number | null
  chapterTitleInputRef: RefObject<{ path: string | null; draft: string; editing: boolean; dirty: boolean; revision: number }>
  clearFinalChapterSaveForPath: (path: string) => void
  commitChapter: (
    intent: ChapterWriteIntent,
    path: string,
    markdown: string,
    options?: { verifyAfterWrite?: (targetPath: string, markdown: string) => Promise<void> },
  ) => Promise<ChapterCommitOutcome>
  fileContentRef: RefObject<string>
  isOutlineIngesting: boolean
  lastLoadedRef: RefObject<string>
  mountedRef: RefObject<boolean>
  observedSeqFor: (path: string) => number | undefined
  project: WikiState["project"]
  restoreRecovery: (entry: ChapterWriteRecovery) => void
  saveTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  selectedFile: string | null
  selectedFileRef: RefObject<string | null>
  setFileContent: (content: string) => void
  setFinalChapterSave: (finalChapterSave: WikiState["finalChapterSave"]) => void
  setIsSavingFinal: Dispatch<SetStateAction<boolean>>
  setSaveStatus: Dispatch<SetStateAction<string>>
  setTitleInput: (draft: string, editing: boolean, userIntent?: boolean, nextDirty?: boolean) => void
  t: TFunction
  writeCoordinator: ReturnType<typeof getChapterWriteCoordinator>
}

export function usePreviewChapterActions(params: UsePreviewChapterActionsParams) {
  const {
    bumpDataVersion,
    canFormatWriting,
    canIngestOutline,
    chapterDisplayTitle,
    chapterFrontmatter,
    chapterHeader,
    chapterNumber,
    chapterTitleInputRef,
    clearFinalChapterSaveForPath,
    commitChapter,
    fileContentRef,
    isOutlineIngesting,
    lastLoadedRef,
    mountedRef,
    observedSeqFor,
    project,
    restoreRecovery,
    saveTimerRef,
    selectedFile,
    selectedFileRef,
    setFileContent,
    setFinalChapterSave,
    setIsSavingFinal,
    setSaveStatus,
    setTitleInput,
    t,
    writeCoordinator,
  } = params

  const normalizeChapterTitleInput = useCallback((title: string) => {
    const trimmed = title.trim()
    if (chapterNumber !== null) {
      return makeDefaultChapterTitle(chapterNumber, trimmed)
    }
    return trimmed
  }, [chapterNumber])

  const commitChapterTitleDraft = useCallback(async () => {
    /* v8 ignore next */
    if (!selectedFile || !isChapterPath(selectedFile) || !chapterHeader) return
    const originalInput = { ...chapterTitleInputRef.current }
    if (!originalInput.editing || !originalInput.dirty || originalInput.draft === chapterDisplayTitle) {
      setTitleInput(chapterDisplayTitle, false, false, false)
      return
    }
    const path = selectedFile
    const sourceMarkdown = fileContentRef.current
    // 意图在任何 await（canonical 路径解析 / 写入）之前捕获：晚恢复的标题不得取得旧正文写许可。
    const intent = writeCoordinator.captureIntent("title", path, observedSeqFor(path))
    const normalizedTitle = normalizeChapterTitleInput(originalInput.draft)
    const fallbackTitle = chapterDisplayTitle || (chapterNumber !== null ? makeDefaultChapterTitle(chapterNumber) : "")
    const nextTitle = normalizedTitle || fallbackTitle
    setTitleInput(nextTitle, false, false, false)
    if (nextTitle === chapterDisplayTitle) return
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const outcome = await commitChapter(intent, path, updateChapterHeading(sourceMarkdown, nextTitle))
    if (outcome.status === "committed") return
    const recoveryPath = outcome.status === "failed" ? outcome.recoveryPath : path
    const existing = writeCoordinator.peekRecovery(recoveryPath)
    const latest = chapterTitleInputRef.current
    const newerInput = latest.path === path && latest.revision > originalInput.revision
    const preservedTitle = newerInput ? { draft: latest.draft, editing: latest.editing }
      : existing?.titleEditing ? { draft: existing.titleDraft, editing: existing.titleEditing }
      : { draft: originalInput.draft, editing: true }
    const detail = outcome.status === "fenced"
      ? "正文在此期间已被采纳或替换"
      : toErrorMessage(outcome.error)
    const recovery: ChapterWriteRecovery = {
      ...existing,
      buffer: existing?.buffer ?? (sourceMarkdown !== lastLoadedRef.current ? sourceMarkdown : undefined),
      path: recoveryPath,
      titleDraft: preservedTitle.draft,
      titleEditing: preservedTitle.editing,
      message: `章节标题未写入：${detail}`,
    }
    writeCoordinator.retainRecovery(recovery)
    // 迟到结果只归原输入；不能覆盖另一章或更新的标题，也不自动重试旧缓冲。
    if (useWikiStore.getState().selectedFile === path && saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    restoreRecovery(recovery)
    console.error("章节标题同步失败:", detail)
  }, [
    chapterDisplayTitle,
    chapterHeader,
    chapterNumber,
    chapterTitleInputRef,
    commitChapter,
    fileContentRef,
    lastLoadedRef,
    normalizeChapterTitleInput,
    observedSeqFor,
    restoreRecovery,
    saveTimerRef,
    selectedFile,
    setTitleInput,
    writeCoordinator,
  ])

  const cancelChapterTitleEditing = useCallback(() => {
    setTitleInput(chapterDisplayTitle, false, true, false)
  }, [chapterDisplayTitle, setTitleInput])

  const handleSaveAsFinal = useCallback(async () => {
    /* v8 ignore next */
    if (!project || !selectedFile || !chapterFrontmatter) return

    const formalPath = selectedFile
    // 评审/回填是长 await：返回后必须确认本次终稿意图仍作用在同一份正文上。
    // 取 ref 而不是本次渲染的 prop —— ref 在每次编辑时同步更新，是「当前正文」的真实快照。
    const bodySnapshot = fileContentRef.current
    // 意图在评审/路径解析/写入任何 await 之前捕获。
    const intent = writeCoordinator.captureIntent("final-save", formalPath, observedSeqFor(formalPath))
    let savePath = formalPath
    const projectPath = project.path
    const updatePhase = (saving: boolean, phase: FinalChapterSavePhase | null, params?: Record<string, string | number>) => {
      /* v8 ignore next */
      setFinalChapterSave({ projectPath, filePath: savePath, saving, phase: phase ?? null, params })
    }

    setIsSavingFinal(true)
    setSaveStatus("")
    updatePhase(true, "saving")

    const novelConfig = useWikiStore.getState().novelConfig

    if (novelConfig.reviewBeforeSave) {
      updatePhase(true, "reviewing")
      try {
        const chapterNumber = chapterFrontmatter.chapterNumber as number | undefined
        const { reviewChapter } = await import("@/lib/novel/review-adapter")
        const results = await reviewChapter(project.path, bodySnapshot, chapterNumber)
        if (results.length > 0) {
          const reviewStore = useReviewStore.getState()
          reviewStore.addNovelReviewEntry({
            id: `chapter-${chapterNumber}-${Date.now()}`,
            chapterNumber: chapterNumber ?? 0,
            results,
            createdAt: new Date().toISOString(),
            resolved: false,
          })
        }
        const errors = results.filter(r => r.severity === "error")
        const warnings = results.filter(r => r.severity === "warning")

        if (errors.length > 0) {
          // 文案键 novel.chapter.reviewBlockedWithErrors 声明了 {{details}}，但此前唯一调用点
          // 只传 {count, warnings} → 具体问题清单永不出现，作者只看到一行 11px 灰字
          // （findings-2 W-08）。这里补上前 3 条可操作信息。
          const details = errors.slice(0, 3).map((r) => r.message).join("；")
          updatePhase(false, "blocked_by_review", { count: errors.length, warnings: warnings.length, details })
          setIsSavingFinal(false)
          return
        }

        if (warnings.length > 0) {
          updatePhase(true, "review_warnings", { count: warnings.length })
        }
      } catch {
        updatePhase(true, "review_failed_proceed")
      }
    }

    // 评审返回后：正文/目标已被替换则本次终稿失效 —— 不写、不标 final、不 ingest，busy 如实结束。
    const isStillTargetFile = (target: string) =>
      mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(target)
    const invalidated = selectedFileRef.current !== formalPath || fileContentRef.current !== bodySnapshot
    if (invalidated) {
      updatePhase(false, null)
      if (isStillTargetFile(formalPath)) {
        setSaveStatus("正文已被更新：本次「保存为终稿」未写入，请重新确认后再试。")
      }
      if (mountedRef.current) setIsSavingFinal(false)
      return
    }

    let formalSaved = false
    let ingestTaskId: string | undefined
    try {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }

      const updatedMarkdown = updateChapterStatus(bodySnapshot, "final")
      const llmConfig = useWikiStore.getState().llmConfig
      const canIngest = novelConfig.autoIngestOnSave && hasUsableLlm(resolveNovelModel(llmConfig, novelConfig, "extract"))
      const outcome = await commitChapter(intent, formalPath, updatedMarkdown, {
        // 终稿回读校验 + 补偿重写属于同一个有效 mutation 许可（不是第二处直接写）。
        verifyAfterWrite: canIngest
          ? async (targetPath, markdown) => {
              const verifyContent = await readFile(targetPath)
              const verifyParsed = parseFrontmatter(verifyContent)
              const verifyFm = verifyParsed.frontmatter as Record<string, unknown> | null
              if (!verifyFm || !isFinalChapter(verifyFm)) {
                await writeFileAtomic(targetPath, markdown)
                await new Promise((resolve) => setTimeout(resolve, 100))
              }
            }
          : undefined,
      })
      if (outcome.status === "fenced") {
        updatePhase(false, null)
        if (isStillTargetFile(formalPath)) {
          setSaveStatus("正文在此期间已被采纳或替换：本次「保存为终稿」未写入。")
        }
        return
      }
      if (outcome.status === "failed") throw outcome.error

      const targetPath = outcome.targetPath
      savePath = targetPath
      if (!outcome.stillCurrent) {
        // 写入后又出现了更新的同目标写入：不冒领 final/ingest。
        updatePhase(false, null)
        if (isStillTargetFile(targetPath)) {
          setSaveStatus("终稿写入已被后续写入取代：本次未标记终稿，也未提取记忆。")
        }
        return
      }
      formalSaved = true

      if (novelConfig.autoIngestOnSave) {
        if (!canIngest) {
          updatePhase(false, "ingest_no_llm")
        } else {
          const chapterTitle = chapterFrontmatter?.title || `第${chapterFrontmatter?.chapterNumber || '?'}章`
          const ingestAbortController = new AbortController()
          ingestTaskId = useImportProgressStore.getState().startTask({
            projectPath: project.path,
            kind: "chapter",
            total: 1,
            currentTitle: String(chapterTitle),
            message: "正在提取章节记忆",
            abortController: ingestAbortController,
          })
          const [{ ingestChapter }, { defaultCanonDualWriteDeps }] = await Promise.all([
            import("@/lib/novel/chapter-ingest"),
            import("@/lib/novel/canon-dual-write"),
          ])
          const result = await ingestChapter(project.path, targetPath, resolveReviewModel(), ingestAbortController.signal, {
            canonDualWriteDeps: defaultCanonDualWriteDeps(),
            llmConfig,
            novelConfig,
          })
          const memory = await readBackMemoryIngest(project.path, targetPath, result)
          const message = formatMemoryIngest(t, memory)
          const status = memory.ingest === "ok" ? "done"
            : memory.failReason === "memory_pending" ? "pending"
              : memory.ingest === "skipped-no-model" || memory.failReason === "not_final" ? "skipped"
                : memory.failReason === "cancelled" ? "cancelled" : "error"
          useImportProgressStore.getState().finishTask(ingestTaskId, status, {
            completed: status === "done" ? 1 : 0,
            total: 1,
            currentTitle: "",
            message,
          })
          if (memory.ingest === "ok" && result.snapshot) {
            updatePhase(false, "ingested", { chapter: result.snapshot.chapterNumber })
          } else if (result.snapshot) {
            updatePhase(false, "ingest_incomplete", { message })
          } else if (memory.ingest === "skipped-no-model") {
            updatePhase(false, "ingest_no_llm")
          } else if (result.failReason === "invalid_chapter_number") {
            updatePhase(false, "ingest_no_chapter_number")
          } else if (result.failReason === "not_final") {
            updatePhase(false, "ingest_not_final")
          } else if (result.failReason === "extract_failed") {
            updatePhase(false, "ingest_extract_failed", { message: (message || result.failReason || "unknown").slice(0, 100) })
          } else {
            updatePhase(false, "ingest_failed", { message: (message || result.failReason || "unknown").slice(0, 100) })
          }
        }
      } else {
        updatePhase(false, "saved")
      }
    } catch (error) {
      const message = toErrorMessage(error)
      if (formalSaved) {
        const ingestMessage = t("mainControl.draftIngestUnexpectedError")
        if (ingestTaskId) useImportProgressStore.getState().finishTask(ingestTaskId, "error", { message: ingestMessage })
        updatePhase(false, "ingest_incomplete", { message: ingestMessage })
      } else {
        updatePhase(false, null)
        if (isStillTargetFile(savePath)) {
          setSaveStatus(t("chat.saveFailed", { message }))
        }
      }
      console.error("[preview-panel] final save or ingest failed:", message)
    } finally {
      if (mountedRef.current) setIsSavingFinal(false)
    }
  }, [chapterFrontmatter, commitChapter, fileContentRef, mountedRef, observedSeqFor, project, saveTimerRef, selectedFile, selectedFileRef, setFinalChapterSave, setIsSavingFinal, setSaveStatus, t, writeCoordinator])

  const handleReingest = useCallback(async () => {
    /* v8 ignore next */
    if (!project || !selectedFile || !chapterFrontmatter) return
    if (!isFinalChapter(chapterFrontmatter)) {
      setSaveStatus(t("novel.chapter.reingestNotFinal"))
      return
    }
    const projectPath = project.path
    const filePath = selectedFile
    const updatePhase = (saving: boolean, phase: FinalChapterSavePhase | null, params?: Record<string, string | number>, reingestReceipt?: VerifiedRebuildReceipt) => {
      /* v8 ignore next */
      setFinalChapterSave({ projectPath, filePath, saving, phase: phase ?? null, params, ...(reingestReceipt ? { reingestReceipt } : {}) })
    }

    setIsSavingFinal(true)
    updatePhase(true, "reingesting")
    setSaveStatus("")
    const chapterTitle = chapterFrontmatter?.title || `第${chapterFrontmatter?.chapterNumber || '?'}章`
    const ingestAbortController = new AbortController()
    const ingestTaskId = useImportProgressStore.getState().startTask({
      projectPath: projectPath,
      kind: "chapter",
      total: 1,
      currentTitle: String(chapterTitle),
      message: "正在重新提取章节记忆",
      abortController: ingestAbortController,
    })
    try {
      const [{ ingestChapter }, { defaultCanonDualWriteDeps }] = await Promise.all([
        import("@/lib/novel/chapter-ingest"),
        import("@/lib/novel/canon-dual-write"),
      ])
      const result = await ingestChapter(projectPath, filePath, resolveReviewModel(), ingestAbortController.signal, {
        canonDualWriteDeps: defaultCanonDualWriteDeps(),
        awaitCommunitySummary: true,
        requireUniqueFinalChapter: true,
      })
      if (result.snapshot) {
        let receipt: VerifiedRebuildReceipt
        try {
          if (chapterNumber === null) throw new Error("Missing expected chapter number.")
          receipt = await verifyRebuildOutcome(normalizePath(projectPath), { path: filePath, chapterNumber }, result)
        } catch (error) {
          const message = toErrorMessage(error).slice(0, 100)
          useImportProgressStore.getState().finishTask(ingestTaskId, "error", {
            completed: 0, total: 1, currentTitle: "",
            message: t("novel.chapter.reingestUnverified", { message }),
          })
          updatePhase(false, "reingest_unverified", { message })
          return
        }
        const verifiedChapter = receipt.receipt.chapterNumber
        useImportProgressStore.getState().finishTask(ingestTaskId, "done", {
          completed: 1, total: 1, currentTitle: "",
          message: t("novel.chapter.reingestVerified", { chapter: verifiedChapter }),
        })
        updatePhase(false, "reingest_verified", { chapter: verifiedChapter }, receipt)
        return
      }
      useImportProgressStore.getState().finishTask(ingestTaskId, "error", {
        completed: 0,
        total: 1,
        currentTitle: "",
        message: `${chapterTitle} 提取失败`,
      })
      if (result.failReason === "invalid_chapter_number") {
        updatePhase(false, "ingest_no_chapter_number")
      } else {
        updatePhase(false, "ingest_failed", { message: (result.failReason || "unknown").slice(0, 100) })
      }
    } catch (error) {
      const message = toErrorMessage(error)
      useImportProgressStore.getState().finishTask(ingestTaskId, "error", { completed: 0, total: 1, currentTitle: "", message: `${chapterTitle} 提取失败` })
      updatePhase(false, "ingest_failed", { message: message.slice(0, 100) })
      if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(filePath)) {
        setSaveStatus(formatOperationError(t, error))
      }
    } finally {
      if (mountedRef.current) setIsSavingFinal(false)
    }
  }, [chapterFrontmatter, chapterNumber, mountedRef, project, selectedFile, selectedFileRef, setFinalChapterSave, setIsSavingFinal, setSaveStatus, t])

  const handleFormatWriting = useCallback(async () => {
    /* v8 ignore next */
    if (!selectedFile || !canFormatWriting) return
    const path = selectedFile
    const source = fileContentRef.current
    // 意图在任何 await 之前捕获；先取得合法许可再改变任何提交状态。
    const intent = writeCoordinator.captureIntent("format", path, observedSeqFor(path))
    const formatted = normalizeChapterWriting(source)
    const admission = writeCoordinator.admitMutation(intent, [path], async () => {
      await writeFileAtomic(path, formatted)
      void syncWikiFtsAfterWrite(project?.path, [path])
      clearFinalChapterSaveForPath?.(path)
      if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(path)) {
        fileContentRef.current = formatted
        lastLoadedRef.current = formatted
        setSaveStatus("")
      }
      bumpDataVersion()
    })
    if (admission.kind === "fenced") {
      // 不预先标成已保存：保留脏输入，如实提示未写入。
      if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(path)) {
        setSaveStatus("排版未写入：正文正在被采纳或已被替换，请重新确认后再试")
      }
      return
    }
    try {
      await admission.result
    } catch (err) {
      // 写失败：保留脏输入/错误，不把内容标成已保存。
      console.error("格式化写作内容失败:", toErrorMessage(err))
      if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(path)) {
        setSaveStatus(formatOperationError(t, err))
      }
      return
    }
    if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(path)) {
      setFileContent(formatted)
    }
  }, [bumpDataVersion, canFormatWriting, clearFinalChapterSaveForPath, fileContentRef, lastLoadedRef, mountedRef, observedSeqFor, project?.path, selectedFile, selectedFileRef, setFileContent, setSaveStatus, t, writeCoordinator])

  const handleIngestOutline = useCallback(() => {
    /* v8 ignore next */
    if (!project || !selectedFile || !canIngestOutline || isOutlineIngesting) return
    setSaveStatus("")
    startOutlineIngestTask(project.path, selectedFile)
  }, [canIngestOutline, isOutlineIngesting, project, selectedFile, setSaveStatus])

  return {
    commitChapterTitleDraft,
    cancelChapterTitleEditing,
    handleSaveAsFinal,
    handleReingest,
    handleFormatWriting,
    handleIngestOutline,
  }
}
