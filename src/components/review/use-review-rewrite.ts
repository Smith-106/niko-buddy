import { useCallback, useState } from "react"
import type { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { buildReviewRewriteAcpPrefillPrompt } from "@/components/novel/antigravity-acp-handoff-helpers"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { resolveDefaultModel } from "@/lib/novel/tools"
import { readFile } from "@/commands/fs"
import {
  restoreDashboardRewriteInMarkdown,
  type DashboardIssueRewriteBackup,
  type DashboardIssueState,
} from "@/lib/dashboard-issue-actions"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import {
  applyReviewRewriteEditsToMarkdown,
  generateReviewRewriteEdits,
  type ReviewRewriteEdit,
  type ReviewRewriteIssue,
} from "@/lib/review-rewrite-plan"
import type { ReviewRewriteEditState } from "./review-cards"
import {
  formatLockedRewriteFailure,
  isAllowedFindingTargetPath,
  runLockedChapterRewrite,
  sanitizeRewriteError,
  syncSelectedEditorAfterRewrite,
  useRewriteLifecycleGuard,
  type RewriteWriteLockHandle,
} from "./review-rewrite-io"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"

export interface ReviewRewriteDialogState {
  item: NovelReviewActionItem
  targetPath: string
  chapterContent: string
  edits: ReviewRewriteEditState[]
}

type TranslateFn = ReturnType<typeof useTranslation>["t"]

export interface UseReviewRewriteOptions {
  project: WikiState["project"]
  issueState: DashboardIssueState
  persistIssueState: (nextState: DashboardIssueState) => Promise<void>
  showAiRewriteAlert: (message: string) => void
  t: TranslateFn
  bumpDataVersion: WikiState["bumpDataVersion"]
  selectedFile: WikiState["selectedFile"]
  setFileContent: WikiState["setFileContent"]
  setPendingEditorHighlight: WikiState["setPendingEditorHighlight"]
  setSelectedFile: WikiState["setSelectedFile"]
  setActiveView: WikiState["setActiveView"]
}

type GenerateRewriteEditsFn = (
  item: NovelReviewActionItem,
  chapterContent: string,
  targetOriginalText?: string,
) => Promise<ReviewRewriteEdit[]>

async function executeReviewViewRewrite(params: {
  projectPath: string
  itemId: string
  rewrites: DashboardIssueState["rewrites"]
  createCancelCheck: (projectPath: string) => () => boolean
  showAiRewriteAlert: (message: string) => void
  t: TranslateFn
  setSelectedFile: WikiState["setSelectedFile"]
  setFileContent: WikiState["setFileContent"]
  setActiveView: WikiState["setActiveView"]
  setPendingEditorHighlight: WikiState["setPendingEditorHighlight"]
}) {
  const backupEntries = Object.entries(params.rewrites)
    .filter(([key]) => key === params.itemId || key.startsWith(`${params.itemId}:`))
    .map(([, backup]) => backup)
  const firstBackup = backupEntries[0]
  if (!firstBackup) return
  if (!isAllowedFindingTargetPath(params.projectPath, firstBackup.targetPath)) {
    logger.warn("UseReviewRewrite", "viewRewrite rejected disallowed target path", {
      projectPath: params.projectPath, targetPath: firstBackup.targetPath,
    })
    params.showAiRewriteAlert(params.t("review.rewriteReadTargetFailed"))
    return
  }
  const isCancelled = params.createCancelCheck(params.projectPath)
  const latestMarkdown = await readFile(firstBackup.targetPath).catch((err) => { logger.warn("UseReviewRewrite", "read chapter before viewRewrite failed", { path: firstBackup.targetPath, error: toErrorMessage(err) }); return "" })
  if (isCancelled() || !latestMarkdown) return
  const highlightText = backupEntries
    .map((backup) => backup.replacementText)
    .find((text) => text && latestMarkdown.includes(text)) || firstBackup.replacementText
  params.setSelectedFile(firstBackup.targetPath)
  params.setFileContent(latestMarkdown)
  params.setActiveView("wiki")
  params.setPendingEditorHighlight({ path: firstBackup.targetPath, text: highlightText, nonce: Date.now() })
}

function collectActiveRewriteEdits(edits: ReviewRewriteEditState[]) {
  return edits
    .filter((edit) => edit.status !== "ignored" && edit.replacementText.trim())
    .map((edit) => ({
      id: edit.id,
      originalText: edit.originalText,
      replacementText: edit.replacementText,
      note: edit.note,
    }))
}

async function executeNovelReviewAiRewrite(params: {
  project: WikiState["project"]
  item: NovelReviewActionItem
  isWriteInFlight: () => boolean
  createCancelCheck: (projectPath: string) => () => boolean
  generateEdits: GenerateRewriteEditsFn
  prefillRewriteInAcp: (item: NovelReviewActionItem) => { slot: "writer"; prompt: string; autoSend: false }
  showAiRewriteAlert: (message: string) => void
  t: TranslateFn
  setRewriteBusyId: React.Dispatch<React.SetStateAction<string | null>>
  setRewriteError: (err: string | null) => void
  setRewriteDialog: React.Dispatch<React.SetStateAction<ReviewRewriteDialogState | null>>
}) {
  const {
    project, item, isWriteInFlight, createCancelCheck, generateEdits, prefillRewriteInAcp,
    showAiRewriteAlert, t, setRewriteBusyId, setRewriteError, setRewriteDialog,
  } = params
  if (!project) {
    showAiRewriteAlert(t("review.rewrite.alertNoProject"))
    return
  }
  if (isWriteInFlight()) return
  const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
  if (!hasUsableLlm(llmConfig)) {
    showAiRewriteAlert(t("review.rewrite.alertNoModel"))
    prefillRewriteInAcp(item)
    return
  }

  const activeProjectPath = project.path
  if (!isAllowedFindingTargetPath(activeProjectPath, item.targetPath)) {
    logger.warn("UseReviewRewrite", "runNovelReviewAiRewrite rejected disallowed target path", {
      projectPath: activeProjectPath,
      targetPath: item.targetPath,
    })
    showAiRewriteAlert(t("review.rewriteReadTargetFailed"))
    return
  }

  const isCancelled = createCancelCheck(activeProjectPath)
  const chapterContent = await readFile(item.targetPath).catch((err) => { logger.warn("UseReviewRewrite", "read chapter before rewrite failed", { path: item.targetPath, error: toErrorMessage(err) }); return "" })
  if (isCancelled()) return
  if (!chapterContent) {
    showAiRewriteAlert(t("review.rewrite.alertNoChapter"))
    return
  }

  setRewriteBusyId(item.id)
  setRewriteError(null)
  setRewriteDialog({ item, targetPath: item.targetPath, chapterContent, edits: [] })

  try {
    const edits = await generateEdits(item, chapterContent)
    if (isCancelled()) return
    if (edits.length === 0) {
      setRewriteError(t("review.rewrite.errorNoEdits"))
      return
    }
    setRewriteDialog((current) => {
      if (!current || current.item.id !== item.id) return current
      return {
        ...current,
        edits: edits.map((edit, index) => ({
          ...edit,
          id: `${item.id}:edit-${index + 1}`,
          status: "pending",
          editing: false,
        })),
      }
    })
  } catch (error) {
    if (isCancelled()) return
    // F-16 (CWE-532 / PAT-DC1-MSG-UI): err.message from the LLM transport may
    // carry provider endpoint URL / auth header — strip before surfacing in
    // the rewriteError banner. Raw message logged to console only.
    const raw = toErrorMessage(error)
    console.error("[ReviewView] AI review rewrite failed:", raw)
    setRewriteError(sanitizeRewriteError(raw) || t("review.rewrite.errorRegenerate"))
  } finally {
    if (!isCancelled()) {
      setRewriteBusyId((current) => (current === item.id ? null : current))
    }
  }
}

async function executeRegenerateOneRewrite(params: {
  projectPath: string
  dialog: ReviewRewriteDialogState
  editId: string
  originalText: string
  createCancelCheck: (projectPath: string) => () => boolean
  generateEdits: GenerateRewriteEditsFn
  t: TranslateFn
  setRewriteBusyId: React.Dispatch<React.SetStateAction<string | null>>
  setRewriteError: (err: string | null) => void
  setRewriteDialog: React.Dispatch<React.SetStateAction<ReviewRewriteDialogState | null>>
}) {
  const {
    projectPath, dialog, editId, originalText, createCancelCheck,
    generateEdits, t, setRewriteBusyId, setRewriteError, setRewriteDialog,
  } = params
  if (!isAllowedFindingTargetPath(projectPath, dialog.targetPath)) {
    logger.warn("UseReviewRewrite", "regenerateOneRewrite rejected disallowed target path", {
      projectPath,
      targetPath: dialog.targetPath,
    })
    setRewriteError(t("review.rewriteReadTargetFailed"))
    return
  }

  const isCancelled = createCancelCheck(projectPath)
  setRewriteBusyId(editId)
  setRewriteError(null)
  try {
    const latestMarkdown = await readFile(dialog.targetPath).catch((err) => { logger.warn("UseReviewRewrite", "read chapter before regenerateOne failed, using cached", { path: dialog.targetPath, error: toErrorMessage(err) }); return dialog.chapterContent })
    if (isCancelled()) return
    const edits = await generateEdits(dialog.item, latestMarkdown, originalText)
    if (isCancelled()) return
    const nextEdit = edits[0]
    if (!nextEdit) {
      setRewriteError(t("review.rewrite.errorSingleNoResult"))
      return
    }
    setRewriteDialog((current) => {
      if (!current || current.item.id !== dialog.item.id) return current
      return {
        ...current,
        edits: current.edits.map((row) => row.id === editId
          ? { ...row, replacementText: nextEdit.replacementText, note: nextEdit.note, status: "pending" }
          : row),
      }
    })
  } catch (error) {
    if (isCancelled()) return
    // F-16 (CWE-532 / PAT-DC1-MSG-UI): catch-path twin of the generate-rewrite
    // catch above. err.message may carry provider URL/auth — strip before UI.
    const raw = toErrorMessage(error)
    console.error("[ReviewView] rewrite apply failed:", raw)
    setRewriteError(sanitizeRewriteError(raw) || t("review.rewrite.errorRegenerate"))
  } finally {
    if (!isCancelled()) {
      setRewriteBusyId((current) => (current === editId ? null : current))
    }
  }
}

async function executeReviewApplyRewrite(params: {
  projectPath: string
  dialog: ReviewRewriteDialogState
  activeEdits: ReturnType<typeof collectActiveRewriteEdits>
  lock: RewriteWriteLockHandle
  issueState: DashboardIssueState
  selectedFile: WikiState["selectedFile"]
  t: TranslateFn
  bumpDataVersion: WikiState["bumpDataVersion"]
  setFileContent: WikiState["setFileContent"]
  setPendingEditorHighlight: WikiState["setPendingEditorHighlight"]
  persistIssueState: (nextState: DashboardIssueState) => Promise<void>
  setRewriteError: (err: string | null) => void
  setRewriteDialog: React.Dispatch<React.SetStateAction<ReviewRewriteDialogState | null>>
}) {
  const {
    projectPath, dialog, activeEdits, lock, issueState, selectedFile, t,
    bumpDataVersion, setFileContent, setPendingEditorHighlight, persistIssueState,
    setRewriteError, setRewriteDialog,
  } = params
  const outcome = await runLockedChapterRewrite({
    projectPath,
    targetPath: dialog.targetPath,
    logTag: "UseReviewRewrite",
    action: "applyRewrite",
    isCancelled: lock.isCancelled,
    transform: (latestMarkdown) => {
      const applyResult = applyReviewRewriteEditsToMarkdown(latestMarkdown, activeEdits)
      if (!applyResult.ok) {
        return {
          ok: false,
          errorMessage: t("review.rewrite.errorAnchorFailed", { count: applyResult.failed.length }),
        }
      }
      return { ok: true, markdown: applyResult.markdown, data: applyResult }
    },
  })
  if (lock.isCancelled()) return
  if (!outcome.ok) {
    const failureMessage = formatLockedRewriteFailure(outcome, t)
    if (failureMessage) setRewriteError(failureMessage)
    return
  }

  bumpDataVersion()
  syncSelectedEditorAfterRewrite({
    selectedFile,
    targetPath: dialog.targetPath,
    markdown: outcome.markdown,
    highlightText: activeEdits[0]?.replacementText ?? "",
    setFileContent,
    setPendingEditorHighlight,
  })

  const nextRewrites = { ...issueState.rewrites }
  for (const applied of outcome.data.applied) {
    nextRewrites[applied.edit.id] = {
      ...applied.backup,
      itemId: applied.edit.id,
      targetPath: dialog.targetPath,
    }
  }
  await persistIssueState({ ...issueState, rewrites: nextRewrites })
  if (lock.isCancelled()) return
  setRewriteError(null)
  setRewriteDialog(null)
}

async function executeReviewRestoreRewrite(params: {
  projectPath: string
  backupEntries: Array<[string, DashboardIssueRewriteBackup]>
  lock: RewriteWriteLockHandle
  issueState: DashboardIssueState
  selectedFile: WikiState["selectedFile"]
  t: TranslateFn
  showAiRewriteAlert: (message: string) => void
  bumpDataVersion: WikiState["bumpDataVersion"]
  setFileContent: WikiState["setFileContent"]
  setPendingEditorHighlight: WikiState["setPendingEditorHighlight"]
  persistIssueState: (nextState: DashboardIssueState) => Promise<void>
}) {
  const {
    projectPath, backupEntries, lock, issueState, selectedFile, t,
    showAiRewriteAlert, bumpDataVersion, setFileContent, setPendingEditorHighlight, persistIssueState,
  } = params
  const firstBackup = backupEntries[0][1]
  const outcome = await runLockedChapterRewrite({
    projectPath,
    targetPath: firstBackup.targetPath,
    logTag: "UseReviewRewrite",
    action: "restoreRewrite",
    isCancelled: lock.isCancelled,
    transform: (latestMarkdown) => {
      let restoredMarkdown = latestMarkdown
      for (const [, backup] of backupEntries) {
        const nextMarkdown = restoreDashboardRewriteInMarkdown(restoredMarkdown, backup)
        if (nextMarkdown) restoredMarkdown = nextMarkdown
      }
      return { ok: true, markdown: restoredMarkdown, data: undefined }
    },
  })
  if (lock.isCancelled()) return
  if (!outcome.ok) {
    const failureMessage = formatLockedRewriteFailure(outcome, t)
    if (failureMessage) showAiRewriteAlert(failureMessage)
    return
  }

  bumpDataVersion()
  syncSelectedEditorAfterRewrite({
    selectedFile,
    targetPath: firstBackup.targetPath,
    markdown: outcome.markdown,
    highlightText: firstBackup.originalText,
    setFileContent,
    setPendingEditorHighlight,
  })
  const rest = { ...issueState.rewrites }
  for (const [key] of backupEntries) {
    delete rest[key]
  }
  await persistIssueState({ ...issueState, rewrites: rest })
}

function dispatchReviewRewriteToAcp(
  item: NovelReviewActionItem,
  setActiveView: WikiState["setActiveView"],
): { slot: "writer"; prompt: string; autoSend: false } {
  const prompt = buildReviewRewriteAcpPrefillPrompt({
    targetPath: item.targetPath,
    message: item.message,
    suggestion: item.suggestion,
    evidence: item.evidence,
    lang: i18n.language,
  })
  const acpStore = useAntigravityAcpStore.getState()
  acpStore.requestSlotHandoff("writer")
  acpStore.setComposerText(prompt)
  setActiveView("antigravityAcp")
  return { slot: "writer", prompt, autoSend: false }
}

/**
 * AI 改写垂直簇（M6-3 自 review-view.tsx 剥离）：
 * rewrite dialog state ×3 + 改写引擎回调 ×7 + edit-state 回调 ×4。
 * 调用方解构同名符号，消费点（action bar / preview dialog）零改动。
 */
export function useReviewRewrite({
  project,
  issueState,
  persistIssueState,
  showAiRewriteAlert,
  t,
  bumpDataVersion,
  selectedFile,
  setFileContent,
  setPendingEditorHighlight,
  setSelectedFile,
  setActiveView,
}: UseReviewRewriteOptions) {
  const [rewriteDialog, setRewriteDialog] = useState<ReviewRewriteDialogState | null>(null)
  const [rewriteBusyId, setRewriteBusyId] = useState<string | null>(null)
  const [rewriteError, setRewriteError] = useState<string | null>(null)

  const handleProjectSwitch = useCallback(() => {
    setRewriteDialog(null)
    setRewriteBusyId(null)
    setRewriteError(null)
  }, [])
  const guard = useRewriteLifecycleGuard(project?.path ?? "", handleProjectSwitch)

  const generateNovelReviewRewriteEdits = useCallback(async (
    item: NovelReviewActionItem,
    chapterContent: string,
    targetOriginalText?: string,
  ): Promise<ReviewRewriteEdit[]> => {
    const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
    const issue: ReviewRewriteIssue = {
      message: item.message,
      suggestion: item.suggestion,
      evidence: item.evidence,
      secondaryEvidence: item.secondaryEvidence,
      chapterContent,
    }
    return generateReviewRewriteEdits(issue, chapterContent, llmConfig, { targetOriginalText })
  }, [])

  const prefillReviewRewriteInAcp = useCallback(
    (item: NovelReviewActionItem) => dispatchReviewRewriteToAcp(item, setActiveView),
    [setActiveView],
  )

  const runNovelReviewAiRewrite = useCallback(async (item: NovelReviewActionItem) => {
    await executeNovelReviewAiRewrite({
      project, item, isWriteInFlight: guard.isWriteInFlight, createCancelCheck: guard.createCancelCheck,
      generateEdits: generateNovelReviewRewriteEdits, prefillRewriteInAcp: prefillReviewRewriteInAcp,
      showAiRewriteAlert, t, setRewriteBusyId, setRewriteError, setRewriteDialog,
    })
  }, [generateNovelReviewRewriteEdits, guard, prefillReviewRewriteInAcp, project, showAiRewriteAlert, t])

  const handleApplyRewrite = useCallback(async () => {
    if (!project || !rewriteDialog || rewriteBusyId === rewriteDialog.item.id || rewriteError) return
    const activeEdits = collectActiveRewriteEdits(rewriteDialog.edits)
    if (activeEdits.length === 0) {
      setRewriteError(t("review.rewrite.errorNoActiveEdits"))
      return
    }
    const itemId = rewriteDialog.item.id
    const lock = guard.acquireWriteLock(project.path)
    if (!lock) return
    setRewriteBusyId(itemId)
    try {
      await executeReviewApplyRewrite({
        projectPath: project.path, dialog: rewriteDialog, activeEdits, lock, issueState, selectedFile,
        t, bumpDataVersion, setFileContent, setPendingEditorHighlight, persistIssueState,
        setRewriteError, setRewriteDialog,
      })
    } finally {
      lock.release()
      if (!lock.isCancelled()) setRewriteBusyId((current) => (current === itemId ? null : current))
    }
  }, [bumpDataVersion, guard, issueState, persistIssueState, project, rewriteBusyId, rewriteDialog, rewriteError, selectedFile, setFileContent, setPendingEditorHighlight, t])

  const handleRegenerateAllRewrite = useCallback(async () => {
    if (!rewriteDialog) return
    setRewriteError(null)
    await runNovelReviewAiRewrite(rewriteDialog.item)
  }, [rewriteDialog, runNovelReviewAiRewrite])

  const handleRegenerateOneRewrite = useCallback(async (editId: string) => {
    if (!project || !rewriteDialog || guard.isWriteInFlight()) return
    const edit = rewriteDialog.edits.find((item) => item.id === editId)
    if (!edit) return
    await executeRegenerateOneRewrite({
      projectPath: project.path, dialog: rewriteDialog, editId, originalText: edit.originalText,
      createCancelCheck: guard.createCancelCheck, generateEdits: generateNovelReviewRewriteEdits,
      t, setRewriteBusyId, setRewriteError, setRewriteDialog,
    })
  }, [generateNovelReviewRewriteEdits, guard, project, rewriteDialog, t])

  const handleRestoreRewrite = useCallback(async (item: NovelReviewActionItem) => {
    if (!project || rewriteBusyId === item.id) return
    const backupEntries = Object.entries(issueState.rewrites)
      .filter(([key]) => key === item.id || key.startsWith(`${item.id}:`))
      .reverse()
    if (backupEntries.length === 0) return
    const lock = guard.acquireWriteLock(project.path)
    if (!lock) return
    setRewriteBusyId(item.id)
    try {
      await executeReviewRestoreRewrite({
        projectPath: project.path, backupEntries, lock, issueState, selectedFile, t,
        showAiRewriteAlert, bumpDataVersion, setFileContent, setPendingEditorHighlight, persistIssueState,
      })
    } finally {
      lock.release()
      if (!lock.isCancelled()) setRewriteBusyId((current) => (current === item.id ? null : current))
    }
  }, [bumpDataVersion, guard, issueState, persistIssueState, project, rewriteBusyId, selectedFile, setFileContent, setPendingEditorHighlight, showAiRewriteAlert, t])

  const handleViewRewrite = useCallback(async (item: NovelReviewActionItem) => {
    if (!project) return
    await executeReviewViewRewrite({
      projectPath: project.path, itemId: item.id, rewrites: issueState.rewrites,
      createCancelCheck: guard.createCancelCheck, showAiRewriteAlert, t,
      setSelectedFile, setFileContent, setActiveView, setPendingEditorHighlight,
    })
  }, [guard, issueState.rewrites, project, setActiveView, setFileContent, setPendingEditorHighlight, setSelectedFile, showAiRewriteAlert, t])

  const handleRewriteEditReplacementChange = useCallback((editId: string, replacementText: string) => {
    setRewriteDialog((current) => current ? { ...current, edits: current.edits.map((edit) => edit.id === editId ? { ...edit, replacementText, status: "pending" } : edit) } : current)
  }, [])
  const handleRewriteEditIgnoredChange = useCallback((editId: string, ignored: boolean) => {
    setRewriteDialog((current) => current ? { ...current, edits: current.edits.map((edit) => edit.id === editId ? { ...edit, status: ignored ? "ignored" : "pending" } : edit) } : current)
  }, [])
  const handleIgnoreAllRewriteEdits = useCallback(() => {
    setRewriteDialog((current) => current ? { ...current, edits: current.edits.map((edit) => ({ ...edit, status: "ignored" })) } : current)
  }, [])
  const handleEditAllRewriteEdits = useCallback(() => {
    setRewriteDialog((current) => current ? { ...current, edits: current.edits.map((edit) => ({ ...edit, status: "pending", editing: true })) } : current)
  }, [])

  return {
    rewriteDialog, setRewriteDialog, rewriteBusyId, rewriteError, setRewriteError,
    generateNovelReviewRewriteEdits, prefillReviewRewriteInAcp, runNovelReviewAiRewrite, handleApplyRewrite,
    handleRegenerateAllRewrite, handleRegenerateOneRewrite, handleRestoreRewrite, handleViewRewrite,
    handleRewriteEditReplacementChange, handleRewriteEditIgnoredChange,
    handleIgnoreAllRewriteEdits, handleEditAllRewriteEdits,
  }
}
