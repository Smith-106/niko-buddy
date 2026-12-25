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
import { isFinalChapter, updateChapterStatus, verifyRebuildOutcome } from "@/lib/novel/chapter"
import { startOutlineIngestTask } from "@/lib/novel/director"
import { formatMemoryIngest, readBackMemoryIngest } from "@/lib/novel/pipeline"
import { resolveReviewModel } from "@/lib/novel/review"
import { resolveNovelModel } from "@/lib/novel/tools"
import type { VerifiedRebuildReceipt } from "@/lib/novel/chapter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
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

type PhaseUpdater = (
  saving: boolean,
  phase: FinalChapterSavePhase | null,
  params?: Record<string, string | number>,
  reingestReceipt?: VerifiedRebuildReceipt,
) => void

async function runPreFinalSaveReview(opts: {
  projectPath: string
  bodySnapshot: string
  chapterFrontmatter: Record<string, unknown>
  updatePhase: PhaseUpdater
}): Promise<boolean> {
  opts.updatePhase(true, "reviewing")
  try {
    const chapterNum = opts.chapterFrontmatter.chapterNumber as number | undefined
    const { reviewChapter } = await import("@/lib/novel/review")
    const results = await reviewChapter(opts.projectPath, opts.bodySnapshot, chapterNum)
    if (results.length > 0) {
      useReviewStore.getState().addNovelReviewEntry({
        id: `chapter-${chapterNum}-${Date.now()}`,
        chapterNumber: chapterNum ?? 0,
        results,
        createdAt: new Date().toISOString(),
        resolved: false,
      })
    }
    const errors = results.filter((r) => r.severity === "error")
    const warnings = results.filter((r) => r.severity === "warning")
    if (errors.length > 0) {
      const details = errors.slice(0, 3).map((r) => r.message).join("；")
      opts.updatePhase(false, "blocked_by_review", { count: errors.length, warnings: warnings.length, details })
      return false
    }
    if (warnings.length > 0) opts.updatePhase(true, "review_warnings", { count: warnings.length })
  } catch (err) {
    logger.warn("preview-panel", "pre-final-save review failed; proceeding with save", { error: toErrorMessage(err) })
    opts.updatePhase(true, "review_failed_proceed")
  }
  return true
}

async function runAutoIngestAfterFinalSave(opts: {
  projectPath: string
  targetPath: string
  chapterFrontmatter: Record<string, unknown>
  llmConfig: WikiState["llmConfig"]
  novelConfig: WikiState["novelConfig"]
  t: TFunction
  updatePhase: PhaseUpdater
  onTaskStarted: (taskId: string) => void
}): Promise<void> {
  const { projectPath, targetPath, chapterFrontmatter, llmConfig, novelConfig, t, updatePhase, onTaskStarted } = opts
  const chapterTitle = chapterFrontmatter?.title || t("components.layout.usePreviewChapterActions.chapterFallback", { chapter: chapterFrontmatter?.chapterNumber || "?" })
  const ingestAbortController = new AbortController()
  const ingestTaskId = useImportProgressStore.getState().startTask({
    projectPath, kind: "chapter", total: 1, currentTitle: String(chapterTitle),
    message: t("components.layout.usePreviewChapterActions.extractingChapterMemory"), abortController: ingestAbortController,
  })
  onTaskStarted(ingestTaskId)
  const [{ ingestChapter }, { defaultCanonDualWriteDeps }] = await Promise.all([
    import("@/lib/novel/chapter"),
    import("@/lib/novel/canon"),
  ])
  const result = await ingestChapter(projectPath, targetPath, resolveReviewModel(), ingestAbortController.signal, {
    canonDualWriteDeps: defaultCanonDualWriteDeps(), llmConfig, novelConfig,
  })
  const memory = await readBackMemoryIngest(projectPath, targetPath, result)
  const message = formatMemoryIngest(t, memory)
  const status = memory.ingest === "ok" ? "done"
    : memory.failReason === "memory_pending" ? "pending"
      : memory.ingest === "skipped-no-model" || memory.failReason === "not_final" ? "skipped"
        : memory.failReason === "cancelled" ? "cancelled" : "error"
  useImportProgressStore.getState().finishTask(ingestTaskId, status, {
    completed: status === "done" ? 1 : 0, total: 1, currentTitle: "", message,
  })
  if (memory.ingest === "ok" && result.snapshot) updatePhase(false, "ingested", { chapter: result.snapshot.chapterNumber })
  else if (result.snapshot) updatePhase(false, "ingest_incomplete", { message })
  else if (memory.ingest === "skipped-no-model") updatePhase(false, "ingest_no_llm")
  else if (result.failReason === "invalid_chapter_number") updatePhase(false, "ingest_no_chapter_number")
  else if (result.failReason === "not_final") updatePhase(false, "ingest_not_final")
  else if (result.failReason === "extract_failed") updatePhase(false, "ingest_extract_failed", { message: (message || result.failReason || "unknown").slice(0, 100) })
  else updatePhase(false, "ingest_failed", { message: (message || result.failReason || "unknown").slice(0, 100) })
}

async function executeSaveAsFinalFlow(opts: {
  project: NonNullable<WikiState["project"]>
  formalPath: string
  chapterFrontmatter: Record<string, unknown>
  params: UsePreviewChapterActionsParams
}): Promise<void> {
  const { project, formalPath, chapterFrontmatter, params } = opts
  const bodySnapshot = params.fileContentRef.current
  const intent = params.writeCoordinator.captureIntent("final-save", formalPath, params.observedSeqFor(formalPath))
  let savePath = formalPath
  const projectPath = project.path
  const updatePhase: PhaseUpdater = (saving, phase, phaseParams) => {
    params.setFinalChapterSave({ projectPath, filePath: savePath, saving, phase, params: phaseParams })
  }
  const isStillTargetFile = (target: string) =>
    params.mountedRef.current && params.selectedFileRef.current !== null && normalizePath(params.selectedFileRef.current) === normalizePath(target)

  params.setIsSavingFinal(true)
  params.setSaveStatus("")
  updatePhase(true, "saving")

  const novelConfig = useWikiStore.getState().novelConfig
  if (novelConfig.reviewBeforeSave) {
    const reviewOk = await runPreFinalSaveReview({ projectPath, bodySnapshot, chapterFrontmatter, updatePhase })
    if (!reviewOk) { params.setIsSavingFinal(false); return }
  }
  if (params.selectedFileRef.current !== formalPath || params.fileContentRef.current !== bodySnapshot) {
    updatePhase(false, null)
    if (isStillTargetFile(formalPath)) params.setSaveStatus(params.t("components.layout.usePreviewChapterActions.saveFinalBodyUpdated"))
    if (params.mountedRef.current) params.setIsSavingFinal(false)
    return
  }

  let formalSaved = false
  let ingestTaskId: string | undefined
  try {
    if (params.saveTimerRef.current) { clearTimeout(params.saveTimerRef.current); params.saveTimerRef.current = null }
    const updatedMarkdown = updateChapterStatus(bodySnapshot, "final")
    const llmConfig = useWikiStore.getState().llmConfig
    const canIngest = novelConfig.autoIngestOnSave && hasUsableLlm(resolveNovelModel(llmConfig, novelConfig, "extract"))
    const outcome = await params.commitChapter(intent, formalPath, updatedMarkdown, {
      verifyAfterWrite: canIngest
        ? async (targetPath, markdown) => {
            const verifyFm = parseFrontmatter(await readFile(targetPath)).frontmatter as Record<string, unknown> | null
            if (!verifyFm || !isFinalChapter(verifyFm)) {
              await writeFileAtomic(targetPath, markdown)
              await new Promise((resolve) => setTimeout(resolve, 100))
            }
          }
        : undefined,
    })
    if (outcome.status === "fenced") {
      updatePhase(false, null)
      if (isStillTargetFile(formalPath)) params.setSaveStatus(params.t("components.layout.usePreviewChapterActions.saveFinalFenced"))
      return
    }
    if (outcome.status === "failed") throw outcome.error
    savePath = outcome.targetPath
    if (!outcome.stillCurrent) {
      updatePhase(false, null)
      if (isStillTargetFile(outcome.targetPath)) params.setSaveStatus(params.t("components.layout.usePreviewChapterActions.saveFinalSuperseded"))
      return
    }
    formalSaved = true
    if (!novelConfig.autoIngestOnSave) { updatePhase(false, "saved"); return }
    if (!canIngest) { updatePhase(false, "ingest_no_llm"); return }
    await runAutoIngestAfterFinalSave({
      projectPath, targetPath: outcome.targetPath, chapterFrontmatter, llmConfig, novelConfig, t: params.t, updatePhase,
      onTaskStarted: (id) => { ingestTaskId = id },
    })
  } catch (error) {
    const message = toErrorMessage(error)
    if (formalSaved) {
      const ingestMessage = params.t("mainControl.draftIngestUnexpectedError")
      if (ingestTaskId) useImportProgressStore.getState().finishTask(ingestTaskId, "error", { message: ingestMessage })
      updatePhase(false, "ingest_incomplete", { message: ingestMessage })
    } else {
      updatePhase(false, null)
      if (isStillTargetFile(savePath)) params.setSaveStatus(params.t("chat.saveFailed", { message }))
    }
    console.error("[preview-panel] final save or ingest failed:", message)
  } finally {
    if (params.mountedRef.current) params.setIsSavingFinal(false)
  }
}

async function executeChapterReingestFlow(opts: {
  projectPath: string
  filePath: string
  chapterFrontmatter: Record<string, unknown>
  chapterNumber: number | null
  mountedRef: RefObject<boolean>
  selectedFileRef: RefObject<string | null>
  setFinalChapterSave: (finalChapterSave: WikiState["finalChapterSave"]) => void
  setIsSavingFinal: Dispatch<SetStateAction<boolean>>
  setSaveStatus: Dispatch<SetStateAction<string>>
  t: TFunction
}): Promise<void> {
  const { projectPath, filePath, chapterFrontmatter, chapterNumber, mountedRef, selectedFileRef, setFinalChapterSave, setIsSavingFinal, setSaveStatus, t } = opts
  const updatePhase: PhaseUpdater = (saving, phase, phaseParams, reingestReceipt) => {
    setFinalChapterSave({ projectPath, filePath, saving, phase, params: phaseParams, ...(reingestReceipt ? { reingestReceipt } : {}) })
  }
  setIsSavingFinal(true)
  updatePhase(true, "reingesting")
  setSaveStatus("")
  const chapterTitle = chapterFrontmatter?.title || t("components.layout.usePreviewChapterActions.chapterFallback", { chapter: chapterFrontmatter?.chapterNumber || "?" })
  const ingestAbortController = new AbortController()
  const ingestTaskId = useImportProgressStore.getState().startTask({
    projectPath, kind: "chapter", total: 1, currentTitle: String(chapterTitle),
    message: t("components.layout.usePreviewChapterActions.reingestingChapterMemory"), abortController: ingestAbortController,
  })
  try {
    const [{ ingestChapter }, { defaultCanonDualWriteDeps }] = await Promise.all([
      import("@/lib/novel/chapter"),
      import("@/lib/novel/canon"),
    ])
    const result = await ingestChapter(projectPath, filePath, resolveReviewModel(), ingestAbortController.signal, {
      canonDualWriteDeps: defaultCanonDualWriteDeps(), awaitCommunitySummary: true, requireUniqueFinalChapter: true,
    })
    if (result.snapshot) {
      let receipt: VerifiedRebuildReceipt
      try {
        if (chapterNumber === null) throw new Error("Missing expected chapter number.")
        receipt = await verifyRebuildOutcome(normalizePath(projectPath), { path: filePath, chapterNumber }, result)
      } catch (error) {
        const message = toErrorMessage(error).slice(0, 100)
        useImportProgressStore.getState().finishTask(ingestTaskId, "error", {
          completed: 0, total: 1, currentTitle: "", message: t("novel.chapter.reingestUnverified", { message }),
        })
        updatePhase(false, "reingest_unverified", { message })
        return
      }
      const verifiedChapter = receipt.receipt.chapterNumber
      useImportProgressStore.getState().finishTask(ingestTaskId, "done", {
        completed: 1, total: 1, currentTitle: "", message: t("novel.chapter.reingestVerified", { chapter: verifiedChapter }),
      })
      updatePhase(false, "reingest_verified", { chapter: verifiedChapter }, receipt)
      return
    }
    useImportProgressStore.getState().finishTask(ingestTaskId, "error", {
      completed: 0, total: 1, currentTitle: "", message: t("components.layout.usePreviewChapterActions.extractChapterFailed", { title: String(chapterTitle) }),
    })
    if (result.failReason === "invalid_chapter_number") updatePhase(false, "ingest_no_chapter_number")
    else updatePhase(false, "ingest_failed", { message: (result.failReason || "unknown").slice(0, 100) })
  } catch (error) {
    const message = toErrorMessage(error)
    useImportProgressStore.getState().finishTask(ingestTaskId, "error", { completed: 0, total: 1, currentTitle: "", message: t("components.layout.usePreviewChapterActions.extractChapterFailed", { title: String(chapterTitle) }) })
    updatePhase(false, "ingest_failed", { message: message.slice(0, 100) })
    if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(filePath)) {
      setSaveStatus(formatOperationError(t, error))
    }
  } finally {
    if (mountedRef.current) setIsSavingFinal(false)
  }
}

export function usePreviewChapterActions(params: UsePreviewChapterActionsParams) {
  const {
    bumpDataVersion, canFormatWriting, canIngestOutline, chapterDisplayTitle, chapterFrontmatter,
    chapterHeader, chapterNumber, chapterTitleInputRef, clearFinalChapterSaveForPath, commitChapter,
    fileContentRef, isOutlineIngesting, lastLoadedRef, mountedRef, observedSeqFor, project,
    restoreRecovery, saveTimerRef, selectedFile, selectedFileRef, setFileContent,
    setFinalChapterSave, setIsSavingFinal, setSaveStatus, setTitleInput, t, writeCoordinator,
  } = params

  const normalizeChapterTitleInput = useCallback((title: string) => {
    const trimmed = title.trim()
    return chapterNumber !== null ? makeDefaultChapterTitle(chapterNumber, trimmed) : trimmed
  }, [chapterNumber])

  const commitChapterTitleDraft = useCallback(async () => {
    if (!selectedFile || !isChapterPath(selectedFile) || !chapterHeader) return
    const originalInput = { ...chapterTitleInputRef.current }
    if (!originalInput.editing || !originalInput.dirty || originalInput.draft === chapterDisplayTitle) {
      setTitleInput(chapterDisplayTitle, false, false, false)
      return
    }
    const path = selectedFile
    const sourceMarkdown = fileContentRef.current
    const intent = writeCoordinator.captureIntent("title", path, observedSeqFor(path))
    const nextTitle = normalizeChapterTitleInput(originalInput.draft) || chapterDisplayTitle || (chapterNumber !== null ? makeDefaultChapterTitle(chapterNumber) : "")
    setTitleInput(nextTitle, false, false, false)
    if (nextTitle === chapterDisplayTitle) return
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    const outcome = await commitChapter(intent, path, updateChapterHeading(sourceMarkdown, nextTitle))
    if (outcome.status === "committed") return
    const recoveryPath = outcome.status === "failed" ? outcome.recoveryPath : path
    const existing = writeCoordinator.peekRecovery(recoveryPath)
    const latest = chapterTitleInputRef.current
    const preservedTitle = latest.path === path && latest.revision > originalInput.revision
      ? { draft: latest.draft, editing: latest.editing }
      : existing?.titleEditing ? { draft: existing.titleDraft, editing: existing.titleEditing }
      : { draft: originalInput.draft, editing: true }
    const detail = outcome.status === "fenced" ? t("components.layout.usePreviewChapterActions.bodyAdoptedOrReplaced") : toErrorMessage(outcome.error)
    const recovery: ChapterWriteRecovery = {
      ...existing,
      buffer: existing?.buffer ?? (sourceMarkdown !== lastLoadedRef.current ? sourceMarkdown : undefined),
      path: recoveryPath, titleDraft: preservedTitle.draft, titleEditing: preservedTitle.editing,
      message: t("components.layout.usePreviewChapterActions.titleNotWritten", { detail }),
    }
    writeCoordinator.retainRecovery(recovery)
    if (useWikiStore.getState().selectedFile === path && saveTimerRef.current) {
      clearTimeout(saveTimerRef.current); saveTimerRef.current = null
    }
    restoreRecovery(recovery)
    console.error(t("components.layout.usePreviewChapterActions.titleSyncFailedLog"), detail)
  }, [chapterDisplayTitle, chapterHeader, chapterNumber, chapterTitleInputRef, commitChapter, fileContentRef, lastLoadedRef, normalizeChapterTitleInput, observedSeqFor, restoreRecovery, saveTimerRef, selectedFile, setTitleInput, t, writeCoordinator])

  const cancelChapterTitleEditing = useCallback(() => {
    setTitleInput(chapterDisplayTitle, false, true, false)
  }, [chapterDisplayTitle, setTitleInput])

  const handleSaveAsFinal = useCallback(async () => {
    if (!project || !selectedFile || !chapterFrontmatter) return
    await executeSaveAsFinalFlow({ project, formalPath: selectedFile, chapterFrontmatter, params })
  }, [chapterFrontmatter, params, project, selectedFile])

  const handleReingest = useCallback(async () => {
    if (!project || !selectedFile || !chapterFrontmatter) return
    if (!isFinalChapter(chapterFrontmatter)) { setSaveStatus(t("novel.chapter.reingestNotFinal")); return }
    await executeChapterReingestFlow({
      projectPath: project.path, filePath: selectedFile, chapterFrontmatter, chapterNumber,
      mountedRef, selectedFileRef, setFinalChapterSave, setIsSavingFinal, setSaveStatus, t,
    })
  }, [chapterFrontmatter, chapterNumber, mountedRef, project, selectedFile, selectedFileRef, setFinalChapterSave, setIsSavingFinal, setSaveStatus, t])

  const handleFormatWriting = useCallback(async () => {
    if (!selectedFile || !canFormatWriting) return
    const path = selectedFile
    const intent = writeCoordinator.captureIntent("format", path, observedSeqFor(path))
    const formatted = normalizeChapterWriting(fileContentRef.current)
    const isSame = () => mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(path)
    const admission = writeCoordinator.admitMutation(intent, [path], async () => {
      await writeFileAtomic(path, formatted)
      void syncWikiFtsAfterWrite(project?.path, [path])
      clearFinalChapterSaveForPath?.(path)
      if (isSame()) { fileContentRef.current = formatted; lastLoadedRef.current = formatted; setSaveStatus("") }
      bumpDataVersion()
    })
    if (admission.kind === "fenced") {
      if (isSame()) setSaveStatus(t("components.layout.usePreviewChapterActions.formatFenced"))
      return
    }
    try {
      await admission.result
    } catch (err) {
      console.error(t("components.layout.usePreviewChapterActions.formatFailedLog"), toErrorMessage(err))
      if (isSame()) setSaveStatus(formatOperationError(t, err))
      return
    }
    if (isSame()) setFileContent(formatted)
  }, [bumpDataVersion, canFormatWriting, clearFinalChapterSaveForPath, fileContentRef, lastLoadedRef, mountedRef, observedSeqFor, project?.path, selectedFile, selectedFileRef, setFileContent, setSaveStatus, t, writeCoordinator])

  const handleIngestOutline = useCallback(() => {
    if (!project || !selectedFile || !canIngestOutline || isOutlineIngesting) return
    setSaveStatus("")
    startOutlineIngestTask(project.path, selectedFile)
  }, [canIngestOutline, isOutlineIngesting, project, selectedFile, setSaveStatus])

  return {
    commitChapterTitleDraft, cancelChapterTitleEditing,
    handleSaveAsFinal, handleReingest, handleFormatWriting, handleIngestOutline,
  }
}
