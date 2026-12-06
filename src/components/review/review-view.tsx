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

function computeNovelReviewActionItems(params: {
  dimensionKey?: SixReviewDimensionKey
  dimensionScoped: boolean
  reviewRun: ReviewWikiState["reviewRun"]
  novelReviewResults: NovelReviewResult[]
  ignored: DashboardIssueState["ignored"]
  resultScoreDimensionKeys?: string[]
  projectPath?: string
}): NovelReviewActionItem[] {
  const { dimensionKey, dimensionScoped, reviewRun, novelReviewResults, ignored, resultScoreDimensionKeys, projectPath } = params
  return dimensionKey
    ? buildVisibleNovelReviewActionItemsForDimensionResults(
        reviewRun?.filePath,
        reviewRun?.dimensionResults,
        ignored,
        dimensionKey,
      )
    /* v8 ignore start */
    : dimensionScoped
    ? buildVisibleNovelReviewActionItemsForScoreDimensions(
        reviewRun?.filePath,
        novelReviewResults,
        ignored,
        resultScoreDimensionKeys ?? [],
        projectPath ? getUserMemoryStore(projectPath) ?? undefined : undefined,
      )
    : buildVisibleNovelReviewActionItems(reviewRun?.filePath, novelReviewResults, ignored)
    /* v8 ignore stop */
}

async function fetchReviewHistoryForProject(params: {
  project: ReviewWikiState["project"]
  reviewHistoryPathRef: ReviewHistoryPathRef
  t: TFunction
  setReviewHistory: (entries: GenerationHistoryEntry[]) => void
  setRewriteError: (msg: string | null) => void
}): Promise<void> {
  const { project, reviewHistoryPathRef, t, setReviewHistory, setRewriteError } = params
  /* v8 ignore next */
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
  /* v8 ignore next */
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
    /* v8 ignore next */
    if (highlight) {
      const anchor = findReviewRewriteAnchors(content, [item.evidence, item.secondaryEvidence])[0]
      /* v8 ignore next */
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
    setAlertMessage(t("review.results.dismiss.titleLabel") + ": " + (projectPath ? "no meta" : "no project")) /* v8 ignore start */ /* v8 ignore stop */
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
    const dir = pageType === "query" ? "queries" : pageType === "entity" ? "entities" : pageType === "concept" ? "concepts" : "queries" /* v8 ignore start */ /* v8 ignore stop */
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
    console.error("审稿创建页面失败:", err)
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
    const confirmed = await requestConfirm(t("review.deleteFileConfirm", { defaultValue: `确认删除该文件吗？\n${filePath}\n此操作不可撤销。` }))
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
      console.error("删除失败:", err)
      resolveItem(id, novelMode ? i18n.t("novel.review.notifications.deleteFailed") : i18n.t("review.notifications.deleteFailed"))
    }
  } else if ((action.startsWith("__create_page__:") || actionLooksLikeCreate(action)) && project) {
    await resolveCreatePageAction({ id, action, pp, novelMode, items, setFileTree, resolveItem })
  } else {
    resolveItem(id, i18n.t(novelMode ? "novel.review.fallbacks.genericActionLabel" : "review.fallbacks.genericActionLabel"))
  }
}

export function ReviewView({ title, emptyMessage, resultScoreDimensionKeys, dimensionKey, characterOnly = false }: ReviewViewProps = {}) {
  const { t } = useTranslation()
  const {
    novelMode, items, resolveItem, setItems, dismissItem, clearResolved, novelReviewEntries,
    dismissNovelReviewEntry, project, selectedFile, selectedReviewFilePath, fileContent,
    setSelectedFile, setFileContent, setActiveView, setFileTree, setPendingEditorHighlight,
    bumpDataVersion, dataVersion, reviewRun,
  } = useReviewViewStores()
  const ui = useReviewUiState()
  const allReviewResults = useMemo(() => reviewRun?.results ?? [], [reviewRun?.results])
  const novelReviewResults = useMemo(
    () => characterOnly ? allReviewResults.filter((item) => item.type === "character_consistency") : allReviewResults,
    [allReviewResults, characterOnly],
  )
  const isReviewing = reviewRun?.running ?? false

  const { cognitionState, breakerStatus, issueState, setIssueState } = useReviewProjectEffects({ novelMode, project, dataVersion, novelReviewResults })
  const dimensionScoped = Boolean(dimensionKey) || resultScoreDimensionKeys !== undefined
  const selectedDimensionResult = dimensionKey ? reviewRun?.dimensionResults?.[dimensionKey] : undefined
  const dimensionMeters = useMemo(() => computeReviewDimensionMeters(reviewRun?.dimensionResults), [reviewRun?.dimensionResults])
  const novelReviewActionItems = useMemo(
    () => computeNovelReviewActionItems({ dimensionKey, dimensionScoped, reviewRun, novelReviewResults, ignored: issueState.ignored, resultScoreDimensionKeys, projectPath: project?.path }),
    [dimensionKey, dimensionScoped, issueState.ignored, novelReviewResults, resultScoreDimensionKeys, reviewRun, project?.path],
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
  const { setAlertMessage, setFindingCompareTarget, resetDismissState, setReviewActionError } = ui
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

  const pending = dimensionScoped ? [] : items.filter((i) => !i.resolved)
  const resolved = dimensionScoped ? [] : items.filter((i) => i.resolved)
  const pendingNovelEntries = dimensionScoped ? [] : novelReviewEntries.filter((entry) => !entry.resolved)
  const headerCount = dimensionScoped ? novelReviewActionItems.length : pending.length + pendingNovelEntries.length
  const showReviewHistory = !dimensionScoped && historyUi.reviewHistory.length > 0
  const reviewButtonLabel = isReviewing
    ? (dimensionKey ? reviewRun?.dimensionProgress || t("review.reviewingDimension") : t("novel.review.reviewing"))
    : (dimensionKey ? t("review.rereviewDimension") : t("novel.review.startReview"))

  return (
    <div className="flex h-full flex-col">
      <ReviewViewHeader
        novelMode={novelMode} isReviewing={isReviewing} breakerStatus={breakerStatus} title={title}
        headerCount={headerCount} allReviewResults={allReviewResults} hasTargetFile={Boolean(selectedReviewFilePath || selectedFile)}
        reviewButtonLabel={reviewButtonLabel} resolvedCount={resolved.length} alertMessage={ui.alertMessage}
        onExportEvidence={() => exportReviewEvidenceChain(allReviewResults)}
        onNovelReview={() => void runNovelReviewAction({ project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, t, loadReviewHistory, setReviewActionError })}
        onClearResolved={clearResolved} onDismissAlert={() => setAlertMessage(null)}
      />
      <ReviewScrollContent
        reviewActionError={ui.reviewActionError} reviewError={reviewRun?.error} dimensionKey={dimensionKey}
        selectedDimensionResult={selectedDimensionResult} measurementFingerprint={reviewRun?.measurementFingerprint}
        dimensionMeters={dimensionMeters} isReviewing={isReviewing}
        reviewThinkingContent={dimensionKey ? reviewRun?.dimensionThinking?.[dimensionKey] : reviewRun?.thinking}
        reviewThinkingTitle={dimensionKey ? t("review.sixDimensionTitle") : t("review.stagedDeepTitle")}
        isEmpty={pending.length === 0 && resolved.length === 0 && pendingNovelEntries.length === 0 && novelReviewActionItems.length === 0 && !showReviewHistory}
        novelMode={novelMode} emptyMessage={emptyMessage} onContinueWriting={() => setActiveView("wiki")}
        pending={pending} resolved={resolved} pendingNovelEntries={pendingNovelEntries} lastBatchIds={lastBatchIds}
        onOpenChapter={(chapterNumber) => void openNovelReviewChapterAction({ project, chapterNumber, t, setReviewActionError, setSelectedFile, setFileContent, setActiveView })}
        onDismissNovelEntry={(id) => dismissNovelReviewEntry?.(id)} onBatchAccept={handleBatchAccept} onBatchUndo={handleBatchUndo}
        onResolve={handleResolve} onDismissItem={dismissItem} dimensionScoped={dimensionScoped}
        novelReviewActionItemsCount={novelReviewActionItems.length} filteredActionItems={filteredActionItems}
        severityFilter={ui.severityFilter} rewrites={issueState.rewrites} rewriteBusyId={rewrite.rewriteBusyId}
        dismissTarget={ui.dismissTarget} dismissPanelId={ui.dismissPanelId} dismissReason={ui.dismissReason}
        dismissNote={ui.dismissNote} onSeverityFilterChange={ui.setSeverityFilter}
        onOpenItem={(item) => void openItem(item)} onOpenHighlight={(item) => void openItem(item, true)}
        onRunAiRewrite={(item) => void rewrite.runNovelReviewAiRewrite(item)} onSetFindingCompareTarget={setFindingCompareTarget}
        onViewRewrite={(item) => void rewrite.handleViewRewrite(item)} onRestoreRewrite={(item) => void rewrite.handleRestoreRewrite(item)}
        onIgnoreItem={(item) => void ignoreItem(item)} onToggleDismissTarget={ui.toggleDismissTarget}
        onDismissReasonChange={ui.setDismissReason} onDismissNoteChange={ui.setDismissNote}
        onConfirmDismiss={(item) => void dismissContinuityFindingAction({ item, reasonCode: ui.dismissReason, note: ui.dismissNote, projectPath: project?.path, t, setAlertMessage, resetDismissState })}
        onCancelDismiss={resetDismissState} showReviewHistory={showReviewHistory}
        reviewHistory={historyUi.reviewHistory} expandedHistoryId={historyUi.expandedHistoryId}
        reviewHistoryPage={historyUi.reviewHistoryPage} reviewEntryResultsPage={historyUi.reviewEntryResultsPage}
        pageSize={historyUi.pageSize} onToggleExpand={(id, expanded) => historyUi.setExpandedHistoryId(expanded ? null : id)}
        onDeleteEntry={(entry) => void deleteReviewHistoryItem({ project, entry, t, setRewriteError: rewrite.setRewriteError, setExpandedHistoryId: historyUi.setExpandedHistoryId, loadReviewHistory })}
        onHistoryPageChange={historyUi.setReviewHistoryPage} onEntryResultsPageChange={historyUi.setReviewEntryResultsPage}
        cognitionState={!dimensionScoped && novelMode ? cognitionState : null} cognitionExpanded={ui.cognitionExpanded}
        onToggleCognition={() => ui.setCognitionExpanded(!ui.cognitionExpanded)}
      />
      <ReviewRewritePreviewDialog
        open={Boolean(rewrite.rewriteDialog)} edits={rewrite.rewriteDialog?.edits ?? []} error={rewrite.rewriteError}
        busy={Boolean(rewrite.rewriteBusyId)} busyId={rewrite.rewriteBusyId}
        onReplacementChange={rewrite.handleRewriteEditReplacementChange} onIgnoredChange={rewrite.handleRewriteEditIgnoredChange}
        onRegenerateOne={(editId) => void rewrite.handleRegenerateOneRewrite(editId)} onRegenerateAll={() => void rewrite.handleRegenerateAllRewrite()}
        onIgnoreAll={rewrite.handleIgnoreAllRewriteEdits} onEditAll={rewrite.handleEditAllRewriteEdits} onApply={() => void rewrite.handleApplyRewrite()}
        onClose={() => {
          /* v8 ignore next */
          if (rewrite.rewriteBusyId === rewrite.rewriteDialog?.item.id) return
          rewrite.setRewriteError(null)
          rewrite.setRewriteDialog(null)
        }}
      />
      {ui.findingCompareTarget ? (
        <FindingCompareDialog
          open finding={ui.findingCompareTarget} chapterContent={fileContent}
          llmConfig={resolveDefaultModel(useWikiStore.getState().llmConfig)} projectPath={project?.path ?? ""} sessionId={reviewRun?.runId ?? ""}
          onClose={() => setFindingCompareTarget(null)} onAccept={() => setFindingCompareTarget(null)} onReject={() => setFindingCompareTarget(null)}
        />
      ) : null}
    </div>
  )
}
