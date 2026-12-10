import { useCallback, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { formatOperationError } from "@/lib/format-operation-error"
import i18n from "@/i18n"
import { dismissFinding } from "@/lib/novel/governance"
import {
  deleteGenerationHistoryEntry,
  listGenerationHistory,
  type ContinuityOverrideReasonCode,
  type GenerationHistoryEntry,
  type NovelReviewResult,
  type SixReviewDimensionKey,
} from "@/lib/novel/review"
import { resolveDefaultModel } from "@/lib/novel/tools"
import { actionLooksLikeCreate, detectPageType, ReviewRewritePreviewDialog } from "./review-cards"
import { useWikiStore } from "@/stores/wiki-store"
import { requestConfirm } from "@/lib/confirm-dialog"
import { getUserMemoryStore } from "@/lib/user-memory/session"
import { writeFileAtomic, readFile, listDirectory, deleteFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { saveDashboardIssueState, type DashboardIssueState } from "@/lib/dashboard-issue-actions"
import {
  buildVisibleNovelReviewActionItemsForDimensionResults,
  buildVisibleNovelReviewActionItemsForScoreDimensions,
  buildVisibleNovelReviewActionItems,
  type NovelReviewActionItem,
} from "@/lib/novel-review-action-items"
import { findReviewRewriteAnchors } from "@/lib/review-rewrite-plan"
import { FindingCompareDialog } from "./finding-compare-dialog"
import { useReviewRewrite } from "./use-review-rewrite"
import { toErrorMessage, todayStamp } from "@/lib/utils"
import {
  appendWikiIndexAndLog,
  computeReviewDimensionMeters,
  exportReviewEvidenceChain,
  openNovelReviewChapterAction,
  resolveOpenPageAction,
  resolveSaveQueryAction,
  runNovelReviewAction,
  useReviewBatchControls,
  useReviewHistoryUiState,
  useReviewProjectEffects,
  useReviewUiState,
  useReviewViewStores,
  type ReviewHistoryPathRef,
  type ReviewStoreState,
  type ReviewWikiState,
} from "./review-view-helpers"
import { ReviewScrollContent, ReviewViewHeader } from "./review-section-panels"

interface ReviewViewProps {
  title?: string
  emptyMessage?: string
  resultScoreDimensionKeys?: string[]
  dimensionKey?: SixReviewDimensionKey
  /** 只展示角色一致性（character_consistency）类型的问题 */
  characterOnly?: boolean
}

const EMPTY_REVIEW_RESULTS: NovelReviewResult[] = []

function computeNovelReviewActionItems(params: {
  dimensionKey?: SixReviewDimensionKey
  dimensionScoped: boolean
  reviewFilePath?: string
  dimensionResults?: NonNullable<ReviewWikiState["reviewRun"]>["dimensionResults"]
  novelReviewResults: NovelReviewResult[]
  ignored: DashboardIssueState["ignored"]
  resultScoreDimensionKeys?: string[]
  projectPath?: string
}): NovelReviewActionItem[] {
  const { dimensionKey, dimensionScoped, reviewFilePath, dimensionResults, novelReviewResults, ignored, resultScoreDimensionKeys, projectPath } = params
  return dimensionKey
    ? buildVisibleNovelReviewActionItemsForDimensionResults(
        reviewFilePath,
        dimensionResults,
        ignored,
        dimensionKey,
      )
    : dimensionScoped
    ? buildVisibleNovelReviewActionItemsForScoreDimensions(
        reviewFilePath,
        novelReviewResults,
        ignored,
        resultScoreDimensionKeys ?? [],
        projectPath ? getUserMemoryStore(projectPath) ?? undefined : undefined,
      )
    : buildVisibleNovelReviewActionItems(reviewFilePath, novelReviewResults, ignored)
}

async function fetchReviewHistoryForProject(params: {
  project: ReviewWikiState["project"]
  reviewHistoryPathRef: ReviewHistoryPathRef
  t: TFunction
  setReviewHistory: (entries: GenerationHistoryEntry[]) => void
  setRewriteError: (msg: string | null) => void
}): Promise<void> {
  const { project, reviewHistoryPathRef, t, setReviewHistory, setRewriteError } = params
  /* v8 ignore next 4 -- 上游 useReviewHistoryUiState/runNovelReviewAction 均已守卫 project 非空 */
  if (!project) {
    setReviewHistory([])
    return
  }
  const requestPath = project.path
  try {
    const history = await listGenerationHistory(requestPath, "review")
    if (reviewHistoryPathRef.current !== requestPath) return
    setReviewHistory(history)
  } catch (err) {
    if (reviewHistoryPathRef.current !== requestPath) return
    setReviewHistory([])
    setRewriteError(formatOperationError(t, err))
  }
}

async function persistDashboardIssueState(
  projectPath: string | undefined,
  nextState: DashboardIssueState,
  setIssueState: (state: DashboardIssueState) => void,
): Promise<void> {
  setIssueState(nextState)
  if (projectPath) {
    await saveDashboardIssueState(projectPath, nextState)
  }
}

async function openActionItemInEditor(params: {
  item: NovelReviewActionItem
  highlight: boolean
  setSelectedFile: ReviewWikiState["setSelectedFile"]
  setFileContent: ReviewWikiState["setFileContent"]
  setActiveView: ReviewWikiState["setActiveView"]
  setPendingEditorHighlight: ReviewWikiState["setPendingEditorHighlight"]
}) {
  const { item, highlight, setSelectedFile, setFileContent, setActiveView, setPendingEditorHighlight } = params
  try {
    const content = await readFile(item.targetPath)
    setSelectedFile(item.targetPath)
    setFileContent(content)
    setActiveView("wiki")
    if (highlight) {
      const anchor = findReviewRewriteAnchors(content, [item.evidence, item.secondaryEvidence])[0]
      if (anchor) {
        setPendingEditorHighlight({
          path: item.targetPath,
          text: anchor.selection.text,
          nonce: Date.now(),
        })
      }
    }
    return { path: item.targetPath, content }
  } catch (error) {
    console.error("[ReviewView] open AI review item failed:", error)
    return null
  }
}

async function dismissContinuityFindingAction(params: {
  item: NovelReviewActionItem
  reasonCode: ContinuityOverrideReasonCode
  note: string
  projectPath: string | undefined
  t: TFunction
  setAlertMessage: (msg: string | null) => void
  resetDismissState: () => void
}): Promise<void> {
  const { item, reasonCode, note, projectPath, t, setAlertMessage, resetDismissState } = params
  const meta = item.continuityMeta
  if (!meta || !projectPath) {
    setAlertMessage(t("review.results.dismiss.titleLabel") + ": " + (projectPath ? "no meta" : "no project"))
    return
  }
  const severity: "warning" | "critical" = item.reviewSeverity === "error" ? "critical" : "warning"
  try {
    await dismissFinding(projectPath, { ref: meta.ref, reasonCode, note, severity }, meta.chapter)
    setAlertMessage(`${t("review.results.dismiss.confirmButton")} (${meta.ref})`)
  } catch (error) {
    setAlertMessage(`${t("review.results.dismiss.titleLabel")}: ${toErrorMessage(error)}`)
  } finally {
    resetDismissState()
  }
}

async function deleteReviewHistoryItem(params: {
  project: ReviewWikiState["project"]
  entry: GenerationHistoryEntry
  t: TFunction
  setRewriteError: (msg: string | null) => void
  setExpandedHistoryId: (updater: (current: string | null) => string | null) => void
  loadReviewHistory: () => Promise<void>
}): Promise<void> {
  const { project, entry, t, setRewriteError, setExpandedHistoryId, loadReviewHistory } = params
  /* v8 ignore next */
  if (!project) return
  const confirmed = await requestConfirm(t("novel.history.deleteConfirm"))
  if (!confirmed) return
  await deleteGenerationHistoryEntry(project.path, entry.filePath).catch((err) => {
    setRewriteError(formatOperationError(t, err))
  })
  setExpandedHistoryId((current) => (current === entry.id ? null : current))
  await loadReviewHistory()
}

async function resolveCreatePageAction(params: {
  id: string
  action: string
  pp: string
  novelMode: boolean
  items: ReviewStoreState["items"]
  setFileTree: ReviewWikiState["setFileTree"]
  resolveItem: ReviewStoreState["resolveItem"]
}): Promise<void> {
  const { id, action, pp, novelMode, items, setFileTree, resolveItem } = params
  const realAction = action.startsWith("__create_page__:") ? action.slice("__create_page__:".length) : action
  const item = items.find((i) => i.id === id)
  if (!item) {
    resolveItem(id, i18n.t(novelMode ? "novel.review.fallbacks.genericActionLabel" : "review.fallbacks.genericActionLabel"))
    return
  }
  try {
    const titlePrefixPattern = new RegExp(`^(${i18n.t(novelMode ? "novel.review.fallbacks.stripTitlePrefixes" : "review.fallbacks.stripTitlePrefixes")})[:\\s]*`, "i")
    const title = item.title.replace(titlePrefixPattern, "").trim() || i18n.t(novelMode ? "novel.review.fallbacks.untitled" : "review.fallbacks.untitled")
    const slug = title.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 50)
    const date = todayStamp()

    const pageType = detectPageType(realAction, item.type)
    const dir = pageType === "query" ? "queries" : pageType === "entity" ? "entities" : pageType === "concept" ? "concepts" : "queries"
    const fileName = `${slug}-${date}.md`
    const filePath = `${pp}/wiki/${dir}/${fileName}`

    const frontmatter = `---\ntype: ${pageType}\ntitle: "${title.replace(/"/g, '\\"')}"\ncreated: ${date}\ntags: []\nrelated: []\n---\n\n`
    await writeFileAtomic(filePath, frontmatter + `# ${title}\n\n${item.description}\n`)

    await appendWikiIndexAndLog({
      pp,
      sectionHeader: `## ${dir.charAt(0).toUpperCase() + dir.slice(1)}`,
      entry: `- [[${dir}/${slug}-${date}|${title}]]`,
      logLine: `- ${date}: Created ${pageType} page \`${fileName}\` from review`,
    })

    const tree = await listDirectory(pp)
    setFileTree(tree)
    useWikiStore.getState().bumpDataVersion()
    resolveItem(id, novelMode ? i18n.t("novel.review.notifications.created", { title }) : i18n.t("review.notifications.createdPage", { title }))
  } catch (err) {
    console.error("Failed to create review page:", err)
    resolveItem(id, novelMode ? i18n.t("novel.review.notifications.createFailed") : i18n.t("review.notifications.createFailed"))
  }
}

async function resolveReviewItemAction(params: {
  id: string
  action: string
  project: ReviewWikiState["project"]
  items: ReviewStoreState["items"]
  setFileTree: ReviewWikiState["setFileTree"]
  resolveItem: ReviewStoreState["resolveItem"]
  t: TFunction
}): Promise<void> {
  const { id, action, project, items, setFileTree, resolveItem, t } = params
  const novelMode = useWikiStore.getState().novelMode
  const pp = project ? normalizePath(project.path) : ""
  if (action.startsWith("save:") && project) {
    await resolveSaveQueryAction({ id, action, pp, novelMode, setFileTree, resolveItem })
  } else if (action.startsWith("open:") && project) {
    await resolveOpenPageAction({ id, action, pp, novelMode, resolveItem })
  } else if (action.startsWith("delete:") && project) {
    const filePath = action.slice(7)
    const confirmed = await requestConfirm(t("review.deleteFileConfirm", { path: filePath }))
    if (!confirmed) {
      resolveItem(id, novelMode ? i18n.t("novel.review.notifications.deleteFailed") : i18n.t("review.notifications.deleteFailed"))
      return
    }
    try {
      await deleteFile(filePath)
      const tree = await listDirectory(pp)
      setFileTree(tree)
      resolveItem(id, novelMode ? i18n.t("novel.review.notifications.deleted") : i18n.t("review.notifications.deleted"))
    } catch (err) {
      console.error("Failed to delete file:", err)
      resolveItem(id, novelMode ? i18n.t("novel.review.notifications.deleteFailed") : i18n.t("review.notifications.deleteFailed"))
    }
  } else if ((action.startsWith("__create_page__:") || actionLooksLikeCreate(action)) && project) {
    await resolveCreatePageAction({ id, action, pp, novelMode, items, setFileTree, resolveItem })
  } else {
    resolveItem(id, i18n.t(novelMode ? "novel.review.fallbacks.genericActionLabel" : "review.fallbacks.genericActionLabel"))
  }
}

function useStableReviewCallbacks(params: {
  allReviewResults: NovelReviewResult[]
  project: ReviewWikiState["project"]
  selectedReviewFilePath: string
  selectedFile: string | null
  fileContent: string
  dimensionKey?: SixReviewDimensionKey
  t: TFunction
  loadReviewHistory: () => Promise<void>
  setReviewActionError: (msg: string | null) => void
  setAlertMessage: (msg: string | null) => void
  setActiveView: ReviewWikiState["setActiveView"]
  setSelectedFile: ReviewWikiState["setSelectedFile"]
  setFileContent: ReviewWikiState["setFileContent"]
  dismissNovelReviewEntry: ReviewStoreState["dismissNovelReviewEntry"]
  openItem: (item: NovelReviewActionItem, highlight?: boolean) => Promise<unknown>
  ignoreItem: (item: NovelReviewActionItem) => Promise<void>
  dismissReason: ContinuityOverrideReasonCode
  dismissNote: string
  resetDismissState: () => void
  setExpandedHistoryId: (updater: string | null | ((current: string | null) => string | null)) => void
  setRewriteError: (msg: string | null) => void
  setCognitionExpanded: (updater: boolean | ((prev: boolean) => boolean)) => void
}) {
  const {
    allReviewResults, project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, t,
    loadReviewHistory, setReviewActionError, setAlertMessage, setActiveView, setSelectedFile,
    setFileContent, dismissNovelReviewEntry, openItem, ignoreItem, dismissReason, dismissNote,
    resetDismissState, setExpandedHistoryId, setRewriteError, setCognitionExpanded,
  } = params
  const handleExportEvidence = useCallback(() => exportReviewEvidenceChain(allReviewResults), [allReviewResults])
  const handleNovelReview = useCallback(
    () => void runNovelReviewAction({ project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, t, loadReviewHistory, setReviewActionError }),
    [project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, t, loadReviewHistory, setReviewActionError],
  )
  const handleDismissAlert = useCallback(() => setAlertMessage(null), [setAlertMessage])
  const handleContinueWriting = useCallback(() => setActiveView("wiki"), [setActiveView])
  const handleOpenChapter = useCallback(
    (chapterNumber: number) => void openNovelReviewChapterAction({ project, chapterNumber, t, setReviewActionError, setSelectedFile, setFileContent, setActiveView }),
    [project, t, setReviewActionError, setSelectedFile, setFileContent, setActiveView],
  )
  const handleDismissNovelEntry = useCallback((id: string) => dismissNovelReviewEntry?.(id), [dismissNovelReviewEntry])
  const handleOpenItem = useCallback((item: NovelReviewActionItem) => void openItem(item), [openItem])
  const handleOpenHighlight = useCallback((item: NovelReviewActionItem) => void openItem(item, true), [openItem])
  const handleIgnoreItem = useCallback((item: NovelReviewActionItem) => void ignoreItem(item), [ignoreItem])
  const handleConfirmDismiss = useCallback(
    (item: NovelReviewActionItem) => void dismissContinuityFindingAction({ item, reasonCode: dismissReason, note: dismissNote, projectPath: project?.path, t, setAlertMessage, resetDismissState }),
    [dismissReason, dismissNote, project?.path, t, setAlertMessage, resetDismissState],
  )
  const handleToggleExpand = useCallback((id: string, expanded: boolean) => setExpandedHistoryId(expanded ? null : id), [setExpandedHistoryId])
  const handleDeleteEntry = useCallback(
    (entry: GenerationHistoryEntry) => void deleteReviewHistoryItem({ project, entry, t, setRewriteError, setExpandedHistoryId, loadReviewHistory }),
    [project, t, setRewriteError, setExpandedHistoryId, loadReviewHistory],
  )
  const handleToggleCognition = useCallback(() => setCognitionExpanded((prev) => !prev), [setCognitionExpanded])

  return {
    handleExportEvidence, handleNovelReview, handleDismissAlert, handleContinueWriting,
    handleOpenChapter, handleDismissNovelEntry, handleOpenItem, handleOpenHighlight,
    handleIgnoreItem, handleConfirmDismiss, handleToggleExpand, handleDeleteEntry,
    handleToggleCognition,
  }
}

export function ReviewView({ title, emptyMessage, resultScoreDimensionKeys, dimensionKey, characterOnly = false }: ReviewViewProps = {}) {
  const { t } = useTranslation()
  const {
    novelMode, items, resolveItem, setItems, dismissItem, clearResolved, novelReviewEntries,
    dismissNovelReviewEntry, project, selectedFile, selectedReviewFilePath, fileContent,
    setSelectedFile, setFileContent, setActiveView, setFileTree, setPendingEditorHighlight,
    bumpDataVersion, dataVersion, reviewRunId, reviewFilePath, isReviewing, reviewError,
    reviewResults, dimensionResults, selectedDimensionResult, measurementFingerprint, dimensionProgress,
  } = useReviewViewStores(dimensionKey)
  const ui = useReviewUiState()
  const allReviewResults = reviewResults ?? EMPTY_REVIEW_RESULTS
  const novelReviewResults = useMemo(
    () => characterOnly ? allReviewResults.filter((item) => item.type === "character_consistency") : allReviewResults,
    [allReviewResults, characterOnly],
  )

  const { cognitionState, breakerStatus, issueState, setIssueState } = useReviewProjectEffects({ novelMode, project, dataVersion, novelReviewResults })
  const dimensionScoped = Boolean(dimensionKey) || resultScoreDimensionKeys !== undefined
  const dimensionMeters = useMemo(() => computeReviewDimensionMeters(dimensionResults), [dimensionResults])
  const novelReviewActionItems = useMemo(
    () => computeNovelReviewActionItems({ dimensionKey, dimensionScoped, reviewFilePath, dimensionResults, novelReviewResults, ignored: issueState.ignored, resultScoreDimensionKeys, projectPath: project?.path }),
    [dimensionKey, dimensionScoped, reviewFilePath, dimensionResults, issueState.ignored, novelReviewResults, resultScoreDimensionKeys, project?.path],
  )
  const filteredActionItems = useMemo(
    () => ui.severityFilter === "all" ? novelReviewActionItems : novelReviewActionItems.filter((item) => (item.reviewSeverity ?? "info") === ui.severityFilter),
    [novelReviewActionItems, ui.severityFilter],
  )

  const reviewHistoryPathRef = useRef<string | undefined>(undefined)
  reviewHistoryPathRef.current = project?.path
  const setRewriteErrorRef = useRef<(message: string | null) => void>(() => {})
  const setReviewHistoryRef = useRef<(entries: GenerationHistoryEntry[]) => void>(() => {})

  const loadReviewHistory = useCallback(
    () => fetchReviewHistoryForProject({ project, reviewHistoryPathRef, t, setReviewHistory: (entries) => setReviewHistoryRef.current(entries), setRewriteError: (msg) => setRewriteErrorRef.current(msg) }),
    [project, t],
  )
  const historyUi = useReviewHistoryUiState({ novelMode, project, loadReviewHistory })
  setReviewHistoryRef.current = historyUi.setReviewHistory

  const persistIssueState = useCallback(
    (nextState: DashboardIssueState) => persistDashboardIssueState(project?.path, nextState, setIssueState),
    [project?.path, setIssueState],
  )
  const { setAlertMessage, setFindingCompareTarget, resetDismissState, setReviewActionError, setCognitionExpanded } = ui
  const rawLlmConfig = useWikiStore((s) => s.llmConfig)
  const findingCompareLlmConfig = useMemo(() => resolveDefaultModel(rawLlmConfig), [rawLlmConfig])
  const closeFindingCompare = useCallback(() => setFindingCompareTarget(null), [setFindingCompareTarget])
  const showAiRewriteAlert = useCallback((msg: string) => setAlertMessage(msg), [setAlertMessage])
  const rewrite = useReviewRewrite({ project, issueState, persistIssueState, showAiRewriteAlert, t, bumpDataVersion, selectedFile, setFileContent, setPendingEditorHighlight, setSelectedFile, setActiveView })
  setRewriteErrorRef.current = rewrite.setRewriteError

  const openItem = useCallback(
    (item: NovelReviewActionItem, highlight = false) => openActionItemInEditor({ item, highlight, setSelectedFile, setFileContent, setActiveView, setPendingEditorHighlight }),
    [setActiveView, setFileContent, setPendingEditorHighlight, setSelectedFile],
  )
  const ignoreItem = useCallback(async (item: NovelReviewActionItem) => {
    if (!issueState.ignored[item.id]) await persistIssueState({ ...issueState, ignored: { ...issueState.ignored, [item.id]: true } })
  }, [issueState, persistIssueState])
  const handleResolve = useCallback(
    (id: string, action: string) => resolveReviewItemAction({ id, action, project, items, setFileTree, resolveItem, t }),
    [project, items, setFileTree, resolveItem, t],
  )
  const { lastBatchIds, handleBatchAccept, handleBatchUndo } = useReviewBatchControls({ items, setItems, resolveItem, t })

  const { pending, resolved, pendingNovelEntries } = useMemo(
    () => dimensionScoped
      ? { pending: [] as ReviewStoreState["items"], resolved: [] as ReviewStoreState["items"], pendingNovelEntries: [] as ReviewStoreState["novelReviewEntries"] }
      : { pending: items.filter((i) => !i.resolved), resolved: items.filter((i) => i.resolved), pendingNovelEntries: novelReviewEntries.filter((entry) => !entry.resolved) },
    [dimensionScoped, items, novelReviewEntries],
  )
  const headerCount = dimensionScoped ? novelReviewActionItems.length : pending.length + pendingNovelEntries.length
  const showReviewHistory = !dimensionScoped && historyUi.reviewHistory.length > 0
  const reviewButtonLabel = isReviewing
    ? (dimensionKey ? dimensionProgress || t("review.reviewingDimension") : t("novel.review.reviewing"))
    : (dimensionKey ? t("review.rereviewDimension") : t("novel.review.startReview"))

  const handlers = useStableReviewCallbacks({
    allReviewResults, project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, t,
    loadReviewHistory, setReviewActionError, setAlertMessage, setActiveView, setSelectedFile,
    setFileContent, dismissNovelReviewEntry, openItem, ignoreItem, dismissReason: ui.dismissReason,
    dismissNote: ui.dismissNote, resetDismissState, setExpandedHistoryId: historyUi.setExpandedHistoryId,
    setRewriteError: rewrite.setRewriteError, setCognitionExpanded,
  })

  return (
    <div className="flex h-full flex-col">
      <ReviewViewHeader
        novelMode={novelMode} isReviewing={isReviewing} breakerStatus={breakerStatus} title={title}
        headerCount={headerCount} allReviewResults={allReviewResults} hasTargetFile={Boolean(selectedReviewFilePath || selectedFile)}
        reviewButtonLabel={reviewButtonLabel} resolvedCount={resolved.length} alertMessage={ui.alertMessage}
        onExportEvidence={handlers.handleExportEvidence} onNovelReview={handlers.handleNovelReview}
        onClearResolved={clearResolved} onDismissAlert={handlers.handleDismissAlert}
      />
      <ReviewScrollContent
        reviewActionError={ui.reviewActionError} reviewError={reviewError} dimensionKey={dimensionKey}
        selectedDimensionResult={selectedDimensionResult} measurementFingerprint={measurementFingerprint}
        dimensionMeters={dimensionMeters} isReviewing={isReviewing}
        reviewThinkingTitle={dimensionKey ? t("review.sixDimensionTitle") : t("review.stagedDeepTitle")}
        isEmpty={pending.length === 0 && resolved.length === 0 && pendingNovelEntries.length === 0 && novelReviewActionItems.length === 0 && !showReviewHistory}
        novelMode={novelMode} emptyMessage={emptyMessage} onContinueWriting={handlers.handleContinueWriting}
        pending={pending} resolved={resolved} pendingNovelEntries={pendingNovelEntries} lastBatchIds={lastBatchIds}
        onOpenChapter={handlers.handleOpenChapter} onDismissNovelEntry={handlers.handleDismissNovelEntry} onBatchAccept={handleBatchAccept} onBatchUndo={handleBatchUndo}
        onResolve={handleResolve} onDismissItem={dismissItem} dimensionScoped={dimensionScoped}
        novelReviewActionItemsCount={novelReviewActionItems.length} filteredActionItems={filteredActionItems}
        severityFilter={ui.severityFilter} rewrites={issueState.rewrites} rewriteBusyId={rewrite.rewriteBusyId}
        dismissTarget={ui.dismissTarget} dismissPanelId={ui.dismissPanelId} dismissReason={ui.dismissReason}
        dismissNote={ui.dismissNote} onSeverityFilterChange={ui.setSeverityFilter}
        onOpenItem={handlers.handleOpenItem} onOpenHighlight={handlers.handleOpenHighlight}
        onRunAiRewrite={rewrite.runNovelReviewAiRewrite} onSetFindingCompareTarget={setFindingCompareTarget}
        onViewRewrite={rewrite.handleViewRewrite} onRestoreRewrite={rewrite.handleRestoreRewrite}
        onIgnoreItem={handlers.handleIgnoreItem} onToggleDismissTarget={ui.toggleDismissTarget}
        onDismissReasonChange={ui.setDismissReason} onDismissNoteChange={ui.setDismissNote}
        onConfirmDismiss={handlers.handleConfirmDismiss} onCancelDismiss={resetDismissState} showReviewHistory={showReviewHistory}
        reviewHistory={historyUi.reviewHistory} expandedHistoryId={historyUi.expandedHistoryId}
        reviewHistoryPage={historyUi.reviewHistoryPage} reviewEntryResultsPage={historyUi.reviewEntryResultsPage}
        pageSize={historyUi.pageSize} onToggleExpand={handlers.handleToggleExpand}
        onDeleteEntry={handlers.handleDeleteEntry} onHistoryPageChange={historyUi.setReviewHistoryPage} onEntryResultsPageChange={historyUi.setReviewEntryResultsPage}
        cognitionState={!dimensionScoped && novelMode ? cognitionState : null} cognitionExpanded={ui.cognitionExpanded}
        onToggleCognition={handlers.handleToggleCognition}
      />
      <ReviewRewritePreviewDialog
        open={Boolean(rewrite.rewriteDialog)} edits={rewrite.rewriteDialog?.edits ?? []} error={rewrite.rewriteError}
        busy={Boolean(rewrite.rewriteBusyId)} busyId={rewrite.rewriteBusyId}
        onReplacementChange={rewrite.handleRewriteEditReplacementChange} onIgnoredChange={rewrite.handleRewriteEditIgnoredChange}
        onRegenerateOne={rewrite.handleRegenerateOneRewrite} onRegenerateAll={rewrite.handleRegenerateAllRewrite}
        onIgnoreAll={rewrite.handleIgnoreAllRewriteEdits} onEditAll={rewrite.handleEditAllRewriteEdits} onApply={rewrite.handleApplyRewrite}
        onClose={() => { if (rewrite.rewriteBusyId !== rewrite.rewriteDialog?.item.id) { rewrite.setRewriteError(null); rewrite.setRewriteDialog(null) } }}
      />
      {ui.findingCompareTarget ? (
        <FindingCompareDialog
          open finding={ui.findingCompareTarget}
          chapterContent={
            selectedFile && normalizePath(selectedFile) === normalizePath(ui.findingCompareTarget.targetPath)
              ? fileContent
              : ""
          }
          llmConfig={findingCompareLlmConfig} projectPath={project?.path ?? ""} sessionId={reviewRunId ?? ""}
          onClose={closeFindingCompare} onAccept={closeFindingCompare} onReject={closeFindingCompare}
        />
      ) : null}
    </div>
  )
}
