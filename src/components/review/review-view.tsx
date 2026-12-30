import { useCallback, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { formatOperationError } from "@/lib/format-operation-error"
import type { WorkflowConfig } from "@/lib/novel/control-plane"
import { dismissFinding } from "@/lib/novel/governance"
import {
  deleteGenerationHistoryEntry,
  listGenerationHistory,
  locateMultiQuoteEvidenceSpan,
  type ContinuityOverrideReasonCode,
  type EvidenceSpan,
  type GenerationHistoryEntry,
  type NovelReviewResult,
  type SixReviewDimensionKey,
} from "@/lib/novel/review"
import { resolveDefaultModel } from "@/lib/novel/tools"
import { ReviewRewritePreviewDialog } from "./review-cards"
import { useWikiStore } from "@/stores/wiki-store"
import { requestConfirm } from "@/lib/confirm-dialog"
import { getUserMemoryStore } from "@/lib/user-memory/session"
import { readFile } from "@/commands/fs"
import { splitChapterHeading } from "@/lib/chapter-selection"
import { parseFrontmatter } from "@/lib/frontmatter"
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
import { toErrorMessage } from "@/lib/utils"
import {
  computeReviewDimensionMeters,
  executeReviewItemAction,
  exportReviewEvidenceChain,
  hasPrefixedSideEffectAction,
  openNovelReviewChapterAction,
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
  workflowConfig?: WorkflowConfig | null
}): NovelReviewActionItem[] {
  const { dimensionKey, dimensionScoped, reviewFilePath, dimensionResults, novelReviewResults, ignored, resultScoreDimensionKeys, projectPath, workflowConfig } = params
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
        ...(workflowConfig ? [workflowConfig] : []),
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
  const requestPath = project!.path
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

function isValidSpanForContent(span: EvidenceSpan | undefined, body: string): span is EvidenceSpan {
  if (!span) return false
  if (span.charStart < 0 || span.charEnd <= span.charStart || span.charEnd > body.length) return false
  const expectedQuote = span.quote?.trim()
  if (expectedQuote && body.slice(span.charStart, span.charEnd).trim() !== expectedQuote) return false
  return true
}

function buildPendingHighlightFromActionItem(
  content: string,
  item: NovelReviewActionItem,
  candidateCursorMap: Map<string, number>,
): Parameters<ReviewWikiState["setPendingEditorHighlight"]>[0] {
  const editorBody = splitChapterHeading(parseFrontmatter(content).body).body
  const chapterNumber = item.continuityMeta?.chapter ?? item.evidenceSpan?.chapterNumber ?? 1
  const validCandidates = (item.ambiguousCandidates ?? []).filter((s) => isValidSpanForContent(s, editorBody))
  if (validCandidates.length > 0) {
    const idx = (candidateCursorMap.get(item.id) ?? 0) % validCandidates.length
    candidateCursorMap.set(item.id, (idx + 1) % validCandidates.length)
    const chosen = validCandidates[idx]!
    return {
      path: item.targetPath,
      text: editorBody.slice(chosen.charStart, chosen.charEnd),
      charStart: chosen.charStart,
      charEnd: chosen.charEnd,
      candidateIndex: idx,
      candidateTotal: validCandidates.length,
      nonce: Date.now(),
    }
  }
  if (isValidSpanForContent(item.evidenceSpan, editorBody)) {
    return {
      path: item.targetPath,
      text: editorBody.slice(item.evidenceSpan.charStart, item.evidenceSpan.charEnd),
      charStart: item.evidenceSpan.charStart,
      charEnd: item.evidenceSpan.charEnd,
      nonce: Date.now(),
    }
  }
  const located = locateMultiQuoteEvidenceSpan(editorBody, [item.evidence, item.secondaryEvidence], chapterNumber)
  if (located.candidates.length > 0) {
    const idx = (candidateCursorMap.get(item.id) ?? 0) % located.candidates.length
    candidateCursorMap.set(item.id, (idx + 1) % located.candidates.length)
    const chosen = located.candidates[idx]!
    return {
      path: item.targetPath,
      text: editorBody.slice(chosen.charStart, chosen.charEnd),
      charStart: chosen.charStart,
      charEnd: chosen.charEnd,
      ...(located.candidates.length > 1
        ? { candidateIndex: idx, candidateTotal: located.candidates.length }
        : {}),
      nonce: Date.now(),
    }
  }
  const anchor = findReviewRewriteAnchors(content, [item.evidence, item.secondaryEvidence])[0]
  if (!anchor) return null
  return {
    path: item.targetPath,
    text: anchor.selection.text,
    nonce: Date.now(),
  }
}

async function openActionItemInEditor(params: {
  item: NovelReviewActionItem
  highlight: boolean
  setSelectedFile: ReviewWikiState["setSelectedFile"]
  setFileContent: ReviewWikiState["setFileContent"]
  setActiveView: ReviewWikiState["setActiveView"]
  setPendingEditorHighlight: ReviewWikiState["setPendingEditorHighlight"]
  candidateCursorMap: Map<string, number>
}) {
  const {
    item,
    highlight,
    setSelectedFile,
    setFileContent,
    setActiveView,
    setPendingEditorHighlight,
    candidateCursorMap,
  } = params
  try {
    const content = await readFile(item.targetPath)
    setSelectedFile(item.targetPath)
    setFileContent(content)
    setActiveView("wiki")
    if (highlight) {
      const request = buildPendingHighlightFromActionItem(content, item, candidateCursorMap)
      if (request) {
        setPendingEditorHighlight(request)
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
  const confirmed = await requestConfirm(t("novel.history.deleteConfirm"))
  if (!confirmed) return
  await deleteGenerationHistoryEntry(project!.path, entry.filePath).catch((err) => {
    setRewriteError(formatOperationError(t, err))
  })
  setExpandedHistoryId((current) => (current === entry.id ? null : current))
  await loadReviewHistory()
}

function useStableReviewCallbacks(params: {
  allReviewResults: NovelReviewResult[]
  project: ReviewWikiState["project"]
  selectedReviewFilePath: string
  selectedFile: string | null
  fileContent: string
  dimensionKey?: SixReviewDimensionKey
  workflowConfig?: WorkflowConfig | null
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
    allReviewResults, project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, workflowConfig, t,
    loadReviewHistory, setReviewActionError, setAlertMessage, setActiveView, setSelectedFile,
    setFileContent, dismissNovelReviewEntry, openItem, ignoreItem, dismissReason, dismissNote,
    resetDismissState, setExpandedHistoryId, setRewriteError, setCognitionExpanded,
  } = params
  const handleExportEvidence = useCallback(() => exportReviewEvidenceChain(allReviewResults), [allReviewResults])
  const handleNovelReview = useCallback(
    () => void runNovelReviewAction({ project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, workflowConfig, t, loadReviewHistory, setReviewActionError }),
    [project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, workflowConfig, t, loadReviewHistory, setReviewActionError],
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

function ReviewBatchSkippedNotice({
  skippedSideEffectCount,
  hasPendingSideEffectItems,
  t,
}: {
  skippedSideEffectCount: number
  hasPendingSideEffectItems: boolean
  t: TFunction
}) {
  if (skippedSideEffectCount <= 0 || !hasPendingSideEffectItems) return null
  return (
    <div
      role="status"
      data-testid="review-batch-skipped-notice"
      className="border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-warning-foreground"
    >
      {t("review.batchSkippedDestructive", {
        count: skippedSideEffectCount,
        defaultValue: "Skipped {{count}} item(s) requiring individual confirmation or file actions.",
      })}
    </div>
  )
}

function ReviewViewDialogs({
  rewrite,
  findingCompareTarget,
  selectedFile,
  fileContent,
  findingCompareLlmConfig,
  projectPath,
  reviewRunId,
  onCloseFindingCompare,
}: {
  rewrite: ReturnType<typeof useReviewRewrite>
  findingCompareTarget: NovelReviewActionItem | null
  selectedFile: string | null
  fileContent: string
  findingCompareLlmConfig: ReturnType<typeof resolveDefaultModel>
  projectPath: string
  reviewRunId: string
  onCloseFindingCompare: () => void
}) {
  return (
    <>
      <ReviewRewritePreviewDialog
        open={Boolean(rewrite.rewriteDialog)} edits={rewrite.rewriteDialog?.edits ?? []} error={rewrite.rewriteError}
        busy={Boolean(rewrite.rewriteBusyId)} busyId={rewrite.rewriteBusyId}
        onReplacementChange={rewrite.handleRewriteEditReplacementChange} onIgnoredChange={rewrite.handleRewriteEditIgnoredChange}
        onRegenerateOne={rewrite.handleRegenerateOneRewrite} onRegenerateAll={rewrite.handleRegenerateAllRewrite}
        onIgnoreAll={rewrite.handleIgnoreAllRewriteEdits} onEditAll={rewrite.handleEditAllRewriteEdits} onApply={rewrite.handleApplyRewrite}
        onClose={() => { if (rewrite.rewriteBusyId !== rewrite.rewriteDialog?.item.id) { rewrite.setRewriteError(null); rewrite.setRewriteDialog(null) } }}
      />
      {findingCompareTarget ? (
        <FindingCompareDialog
          open finding={findingCompareTarget}
          chapterContent={
            selectedFile && normalizePath(selectedFile) === normalizePath(findingCompareTarget.targetPath)
              ? fileContent
              : ""
          }
          llmConfig={findingCompareLlmConfig} projectPath={projectPath} sessionId={reviewRunId}
          onClose={onCloseFindingCompare} onAccept={onCloseFindingCompare} onReject={onCloseFindingCompare}
        />
      ) : null}
    </>
  )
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

  const { cognitionState, breakerStatus, issueState, setIssueState, workflowConfig } = useReviewProjectEffects({ novelMode, project, dataVersion, novelReviewResults })
  const dimensionScoped = Boolean(dimensionKey) || resultScoreDimensionKeys !== undefined
  const dimensionMeters = useMemo(() => computeReviewDimensionMeters(dimensionResults), [dimensionResults])
  const novelReviewActionItems = useMemo(
    () => computeNovelReviewActionItems({ dimensionKey, dimensionScoped, reviewFilePath, dimensionResults, novelReviewResults, ignored: issueState.ignored, resultScoreDimensionKeys, projectPath: project?.path, workflowConfig }),
    [dimensionKey, dimensionScoped, reviewFilePath, dimensionResults, issueState.ignored, novelReviewResults, resultScoreDimensionKeys, project?.path, workflowConfig],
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

  const candidateCursorRef = useRef<Map<string, number>>(new Map())
  const openItem = useCallback(
    (item: NovelReviewActionItem, highlight = false) => openActionItemInEditor({
      item,
      highlight,
      setSelectedFile,
      setFileContent,
      setActiveView,
      setPendingEditorHighlight,
      candidateCursorMap: candidateCursorRef.current,
    }),
    [setActiveView, setFileContent, setPendingEditorHighlight, setSelectedFile],
  )
  const ignoreItem = useCallback(async (item: NovelReviewActionItem) => {
    if (!issueState.ignored[item.id]) await persistIssueState({ ...issueState, ignored: { ...issueState.ignored, [item.id]: true } })
  }, [issueState, persistIssueState])
  const handleResolve = useCallback(
    (id: string, action: string) => executeReviewItemAction({ id, action, project, items, setFileTree, resolveItem, t }),
    [project, items, setFileTree, resolveItem, t],
  )
  const { lastBatchIds, skippedSideEffectCount, handleBatchAccept, handleBatchUndo } = useReviewBatchControls({ items, setItems, resolveItem, t })

  const { pending, resolved, pendingNovelEntries } = useMemo(
    () => dimensionScoped
      ? { pending: [] as ReviewStoreState["items"], resolved: [] as ReviewStoreState["items"], pendingNovelEntries: [] as ReviewStoreState["novelReviewEntries"] }
      : { pending: items.filter((i) => !i.resolved), resolved: items.filter((i) => i.resolved), pendingNovelEntries: novelReviewEntries.filter((entry) => !entry.resolved) },
    [dimensionScoped, items, novelReviewEntries],
  )
  const hasPendingSideEffectItems = useMemo(() => pending.some(hasPrefixedSideEffectAction), [pending])
  const headerCount = dimensionScoped ? novelReviewActionItems.length : pending.length + pendingNovelEntries.length
  const showReviewHistory = !dimensionScoped && historyUi.reviewHistory.length > 0
  const reviewButtonLabel = isReviewing
    ? (dimensionKey ? dimensionProgress || t("review.reviewingDimension") : t("novel.review.reviewing"))
    : (dimensionKey ? t("review.rereviewDimension") : t("novel.review.startReview"))

  const handlers = useStableReviewCallbacks({
    allReviewResults, project, selectedReviewFilePath, selectedFile, fileContent, dimensionKey, workflowConfig, t,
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
      <ReviewBatchSkippedNotice skippedSideEffectCount={skippedSideEffectCount} hasPendingSideEffectItems={hasPendingSideEffectItems} t={t} />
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
      <ReviewViewDialogs
        rewrite={rewrite} findingCompareTarget={ui.findingCompareTarget} selectedFile={selectedFile}
        fileContent={fileContent} findingCompareLlmConfig={findingCompareLlmConfig}
        projectPath={project?.path ?? ""} reviewRunId={reviewRunId ?? ""} onCloseFindingCompare={closeFindingCompare}
      />
    </div>
  )
}
