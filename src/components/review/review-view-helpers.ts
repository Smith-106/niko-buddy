import { useCallback, useEffect, useId, useState, type RefObject } from "react"
import type { TFunction } from "i18next"
import { formatOperationError } from "@/lib/format-operation-error"
import { findChapterFileByNumber } from "@/lib/novel/chapter"
import { getCircuitBreakerStatus, loadCognitionState, loadEmotionLedger, type CognitionState } from "@/lib/novel/character"
import { loadWorkflowConfig, type WorkflowConfig } from "@/lib/novel/control-plane"
import { exportEvidenceChainForReview } from "@/lib/novel/export-kit"
import {
  SIX_REVIEW_DIMENSION_ORDER,
  startNovelReviewRun,
  startSixDimensionReviewRun,
  type ContinuityOverrideReasonCode,
  type GenerationHistoryEntry,
  type NovelReviewResult,
  type SixReviewDimensionKey,
} from "@/lib/novel/review"
import { PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { useReviewStore, type ReviewItem } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import { requestConfirm } from "@/lib/confirm-dialog"
import { writeFileAtomic, readFile, listDirectory, deleteFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { actionLooksLikeCreate, detectPageType } from "./review-cards"
import {
  createEmptyDashboardIssueState,
  loadDashboardIssueState,
  type DashboardIssueState,
} from "@/lib/dashboard-issue-actions"
import i18n from "@/i18n"
import { logger, todayStamp, toErrorMessage } from "@/lib/utils"

export type ReviewWikiState = ReturnType<typeof useWikiStore.getState>
export type ReviewStoreState = ReturnType<typeof useReviewStore.getState>
export type ReviewSeverityFilter = "all" | "error" | "warning" | "info"

const EMPTY_NOVEL_REVIEW_ENTRIES: ReviewStoreState["novelReviewEntries"] = []

export const DISMISS_REASON_CODES = [
  "intentional_death",
  "intentional_absence",
  "intentional_flashback",
  "posthumous_by_design",
  "false_positive",
  "state_layer_fix",
] as const

export interface DimensionMeterRow {
  key: SixReviewDimensionKey
  label: string
  score: number
}

export function computeReviewDimensionMeters(
  results: NonNullable<ReviewWikiState["reviewRun"]>["dimensionResults"] | undefined,
  t: (key: string) => string = (key) => i18n.t(key),
): DimensionMeterRow[] {
  if (!results) return []
  return SIX_REVIEW_DIMENSION_ORDER.flatMap((key) => {
    const row = results[key]
    if (!row || typeof row.score !== "number" || !Number.isFinite(row.score)) return []
    return [{ key, label: t(`reviewCenter.dimension.${key}`), score: row.score }]
  })
}

export function useReviewViewStores(dimensionKey?: SixReviewDimensionKey) {
  const novelMode = useWikiStore((s) => s.novelMode)
  const items = useReviewStore((s) => s.items)
  const resolveItem = useReviewStore((s) => s.resolveItem)
  const setItems = useReviewStore((s) => s.setItems)
  const dismissItem = useReviewStore((s) => s.dismissItem)
  const clearResolved = useReviewStore((s) => s.clearResolved)
  // BLOCKING-7 防御读取：既有测试 mock 若未补全该字段则安全回退稳定空数组
  const novelReviewEntries = useReviewStore((s) => s.novelReviewEntries) ?? EMPTY_NOVEL_REVIEW_ENTRIES
  const dismissNovelReviewEntry = useReviewStore((s) => s.dismissNovelReviewEntry)
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const fileContent = useWikiStore((s) => s.fileContent)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setPendingEditorHighlight = useWikiStore((s) => s.setPendingEditorHighlight)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  // 精确拆分 reviewRun 字段订阅：排除高频流式 thinking / dimensionThinking，隔离流式卡片重渲染
  const reviewRunId = useWikiStore((s) => s.reviewRun?.runId)
  const reviewFilePath = useWikiStore((s) => s.reviewRun?.filePath)
  const isReviewing = useWikiStore((s) => s.reviewRun?.running ?? false)
  const reviewError = useWikiStore((s) => s.reviewRun?.error)
  const reviewResults = useWikiStore((s) => s.reviewRun?.results)
  const dimensionResults = useWikiStore((s) => s.reviewRun?.dimensionResults)
  const selectedDimensionResult = useWikiStore((s) =>
    dimensionKey ? s.reviewRun?.dimensionResults?.[dimensionKey] : undefined,
  )
  const measurementFingerprint = useWikiStore((s) => s.reviewRun?.measurementFingerprint)
  const dimensionProgress = useWikiStore((s) =>
    dimensionKey ? s.reviewRun?.dimensionProgress : undefined,
  )

  return {
    novelMode,
    items,
    resolveItem,
    setItems,
    dismissItem,
    clearResolved,
    novelReviewEntries,
    dismissNovelReviewEntry,
    project,
    selectedFile,
    selectedReviewFilePath,
    fileContent,
    setSelectedFile,
    setFileContent,
    setActiveView,
    setFileTree,
    setPendingEditorHighlight,
    bumpDataVersion,
    dataVersion,
    reviewRunId,
    reviewFilePath,
    isReviewing,
    reviewError,
    reviewResults,
    dimensionResults,
    selectedDimensionResult,
    measurementFingerprint,
    dimensionProgress,
  }
}

export function useReviewProjectEffects(params: {
  novelMode: boolean
  project: ReviewWikiState["project"]
  dataVersion: number
  novelReviewResults: NovelReviewResult[]
}) {
  const { novelMode, project, dataVersion, novelReviewResults } = params
  const [cognitionState, setCognitionState] = useState<CognitionState | null>(null)
  const [breakerStatus, setBreakerStatus] = useState<{ status: "tripped" | "armed" | "open"; reason: string } | null>(null)
  const [issueState, setIssueState] = useState<DashboardIssueState>(createEmptyDashboardIssueState())
  const [workflowConfig, setWorkflowConfig] = useState<WorkflowConfig | null>(null)

  useEffect(() => {
    if (!novelMode || !project) {
      setCognitionState(null)
      return
    }
    let cancelled = false
    loadCognitionState(project.path)
      .then((s) => { if (!cancelled) setCognitionState(s) })
      .catch((err) => { logger.warn("ReviewViewHelpers", "loadCognitionState failed", { error: toErrorMessage(err) }); if (!cancelled) setCognitionState(null) })
    return () => { cancelled = true }
  }, [novelMode, project, novelReviewResults, dataVersion])

  // F-003 BreakerStatusBadge: 加载情绪账本熔断器状态 (tripped/armed/open)，机械层零 LLM。
  useEffect(() => {
    if (!project?.path || !novelMode) {
      setBreakerStatus(null)
      return
    }
    let cancelled = false
    loadEmotionLedger(project.path)
      .then((store) => {
        if (!cancelled) setBreakerStatus(getCircuitBreakerStatus(store, -0.6))
      })
      .catch((err) => { logger.warn("ReviewViewHelpers", "loadEmotionLedger failed", { error: toErrorMessage(err) }); if (!cancelled) setBreakerStatus(null) })
    return () => { cancelled = true }
  }, [project?.path, novelMode, dataVersion])

  useEffect(() => {
    if (!project?.path) {
      setIssueState(createEmptyDashboardIssueState())
      return
    }
    let cancelled = false
    loadDashboardIssueState(project.path)
      .then((state) => { if (!cancelled) setIssueState(state) })
      .catch((err) => { logger.warn("ReviewViewHelpers", "loadDashboardIssueState failed", { error: toErrorMessage(err) }); if (!cancelled) setIssueState(createEmptyDashboardIssueState()) })
    return () => { cancelled = true }
  }, [project?.path])

  useEffect(() => {
    if (!project?.path || !novelMode) {
      setWorkflowConfig(null)
      return
    }
    let cancelled = false
    loadWorkflowConfig(project.path)
      .then((cfg) => { if (!cancelled) setWorkflowConfig(cfg) })
      .catch((err) => { logger.warn("ReviewViewHelpers", "loadWorkflowConfig failed", { error: toErrorMessage(err) }); if (!cancelled) setWorkflowConfig(null) })
    return () => { cancelled = true }
  }, [project?.path, novelMode, dataVersion])

  return { cognitionState, breakerStatus, issueState, setIssueState, workflowConfig }
}

function isPrefixedSideEffectAction(action: string): boolean {
  return (
    action.startsWith("delete:") ||
    action.startsWith("save:") ||
    action.startsWith("__create_page__:") ||
    actionLooksLikeCreate(action)
  )
}

export function hasPrefixedSideEffectAction(item: ReviewItem): boolean {
  return item.options?.some((o) => isPrefixedSideEffectAction(o.action)) ?? false
}

export function useReviewBatchControls(params: {
  items: ReviewStoreState["items"]
  setItems: ReviewStoreState["setItems"]
  resolveItem: ReviewStoreState["resolveItem"]
  t: TFunction
}) {
  const { items, setItems, resolveItem, t } = params
  const [lastBatchIds, setLastBatchIds] = useState<string[] | null>(null)
  const [skippedSideEffectCount, setSkippedSideEffectCount] = useState(0)

  const handleBatchAccept = useCallback(async () => {
    const unresolved = items.filter((i) => !i.resolved)
    const skippedSideEffects = unresolved.filter(hasPrefixedSideEffectAction)
    const safeTargets = unresolved.filter((i) => !hasPrefixedSideEffectAction(i))
    if (safeTargets.length === 0) {
      setSkippedSideEffectCount(skippedSideEffects.length)
      return
    }
    if (!(await requestConfirm(t("review.batchAcceptConfirm", { count: safeTargets.length })))) return
    const ids = safeTargets.map((i) => i.id)
    ids.forEach((id) => resolveItem(id, "batch-accept"))
    setLastBatchIds(ids)
    setSkippedSideEffectCount(skippedSideEffects.length)
  }, [items, resolveItem, t])

  const handleBatchUndo = useCallback(() => {
    if (!lastBatchIds) return
    setItems(items.map((i) =>
      lastBatchIds.includes(i.id) && i.resolvedAction === "batch-accept"
        ? { ...i, resolved: false, resolvedAction: undefined }
        : i,
    ))
    setLastBatchIds(null)
    setSkippedSideEffectCount(0)
  }, [items, lastBatchIds, setItems])

  return { lastBatchIds, skippedSideEffectCount, handleBatchAccept, handleBatchUndo }
}

/** 聚合审稿视图的筛选、告警、对比与异议驳回 UI 状态 */
export function useReviewUiState() {
  const [cognitionExpanded, setCognitionExpanded] = useState(false)
  const [reviewActionError, setReviewActionError] = useState<string | null>(null)
  const [alertMessage, setAlertMessage] = useState<string | null>(null)
  const [findingCompareTarget, setFindingCompareTarget] = useState<NovelReviewActionItem | null>(null)
  const [dismissTarget, setDismissTarget] = useState<NovelReviewActionItem | null>(null)
  const [dismissReason, setDismissReason] = useState<ContinuityOverrideReasonCode>("false_positive")
  const [dismissNote, setDismissNote] = useState("")
  const [severityFilter, setSeverityFilter] = useState<ReviewSeverityFilter>("all")
  const dismissPanelId = useId()

  const resetDismissState = useCallback(() => {
    setDismissTarget(null)
    setDismissReason("false_positive")
    setDismissNote("")
  }, [])

  const toggleDismissTarget = useCallback((item: NovelReviewActionItem) => {
    setDismissReason("false_positive")
    setDismissNote("")
    setDismissTarget((prev) => (prev?.id === item.id ? null : item))
  }, [])

  return {
    cognitionExpanded,
    setCognitionExpanded,
    reviewActionError,
    setReviewActionError,
    alertMessage,
    setAlertMessage,
    findingCompareTarget,
    setFindingCompareTarget,
    dismissTarget,
    dismissReason,
    setDismissReason,
    dismissNote,
    setDismissNote,
    severityFilter,
    setSeverityFilter,
    dismissPanelId,
    resetDismissState,
    toggleDismissTarget,
  }
}

export function useReviewHistoryUiState(params: {
  novelMode: boolean
  project: ReviewWikiState["project"]
  loadReviewHistory: () => Promise<void>
}) {
  const { novelMode, project, loadReviewHistory } = params
  const [reviewHistory, setReviewHistory] = useState<GenerationHistoryEntry[]>([])
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null)
  const [reviewHistoryPage, setReviewHistoryPage] = useState(0)
  const [reviewEntryResultsPage, setReviewEntryResultsPage] = useState(0)

  // 展开项切换时，嵌套结果回到首页。
  useEffect(() => { setReviewEntryResultsPage(0) }, [expandedHistoryId])

  useEffect(() => {
    if (novelMode && project) {
      void loadReviewHistory()
      return
    }
    setReviewHistory([])
    setExpandedHistoryId(null)
  }, [novelMode, project, loadReviewHistory])

  return {
    reviewHistory,
    setReviewHistory,
    expandedHistoryId,
    setExpandedHistoryId,
    reviewHistoryPage,
    setReviewHistoryPage,
    reviewEntryResultsPage,
    setReviewEntryResultsPage,
    pageSize: PAGINATION_PAGE_SIZE,
  }
}

async function appendWikiIndexAndLog(params: {
  pp: string
  sectionHeader: string
  entry: string
  logLine: string
}): Promise<void> {
  const { pp, sectionHeader, entry, logLine } = params
  const indexPath = `${pp}/wiki/index.md`
  let indexContent = ""
  try { indexContent = await readFile(indexPath) } catch (err) { logger.warn("ReviewViewHelpers", "read wiki index.md failed, initializing", { error: toErrorMessage(err) }); indexContent = "# Wiki Index\n" }
  if (indexContent.includes(sectionHeader)) {
    indexContent = indexContent.replace(new RegExp(`(${sectionHeader}\n)`), `$1${entry}\n`)
  } else {
    indexContent = indexContent.trimEnd() + `\n\n${sectionHeader}\n${entry}\n`
  }
  await writeFileAtomic(indexPath, indexContent)

  const logPath = `${pp}/wiki/log.md`
  let logContent = ""
  try { logContent = await readFile(logPath) } catch (err) { logger.warn("ReviewViewHelpers", "read wiki log.md failed, initializing", { error: toErrorMessage(err) }); logContent = "# Wiki Log\n" }
  await writeFileAtomic(logPath, logContent.trimEnd() + `\n${logLine}\n`)
}

async function resolveSaveQueryAction(params: {
  id: string
  action: string
  pp: string
  novelMode: boolean
  setFileTree: ReviewWikiState["setFileTree"]
  resolveItem: ReviewStoreState["resolveItem"]
}): Promise<void> {
  const { id, action, pp, novelMode, setFileTree, resolveItem } = params
  try {
    const encoded = action.slice(5)
    const content = decodeURIComponent(atob(encoded))
    const cleanContent = content
      .replace(/<!--\s*save-worthy:.*?-->/g, "")
      .replace(/<!--\s*sources:.*?-->/g, "")
      .trimEnd()

    const firstLine = cleanContent.split("\n").find((l) => l.trim() && !l.startsWith("<!--"))?.replace(/^#+\s*/, "").trim()
      ?? i18n.t(novelMode ? "novel.review.fallbacks.savedQueryTitle" : "review.fallbacks.savedQueryTitle")
    const title = firstLine.slice(0, 60)
    const slug = title.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 50)
    const date = todayStamp()
    const fileName = `${slug}-${date}.md`
    const filePath = `${pp}/wiki/queries/${fileName}`

    const frontmatter = `---\ntype: query\ntitle: "${title.replace(/"/g, '\\"')}"\ncreated: ${date}\ntags: []\n---\n\n`
    await writeFileAtomic(filePath, frontmatter + cleanContent)

    await appendWikiIndexAndLog({
      pp,
      sectionHeader: "## Queries",
      entry: `- [[queries/${slug}-${date}|${title}]]`,
      logLine: `- ${date}: Saved query page \`${fileName}\``,
    })

    const tree = await listDirectory(pp)
    setFileTree(tree)
    resolveItem(id, novelMode ? i18n.t("novel.review.notifications.savedToChapterLibrary") : i18n.t("review.notifications.savedToWiki"))
  } catch (err) {
    console.error("Failed to write review page to wiki:", err)
    resolveItem(id, novelMode ? i18n.t("novel.review.notifications.saveFailed") : i18n.t("review.notifications.saveFailed"))
  }
}

async function resolveOpenPageAction(params: {
  id: string
  action: string
  pp: string
  novelMode: boolean
  resolveItem: ReviewStoreState["resolveItem"]
}): Promise<void> {
  const { id, action, pp, novelMode, resolveItem } = params
  const page = action.slice(5)
  const candidates = [`${pp}/wiki/${page}`, `${pp}/wiki/${page}.md`]
  let opened = false
  for (const path of candidates) {
    try {
      const content = await readFile(path)
      useWikiStore.getState().setSelectedFile(path)
      useWikiStore.getState().setFileContent(content)
      useWikiStore.getState().setActiveView("wiki")
      opened = true
      break
    } catch (err) {
      logger.warn("ReviewViewHelpers", "resolveOpenPageAction candidate unreadable", { path, error: toErrorMessage(err) })
    }
  }
  resolveItem(
    id,
    opened
      ? (novelMode ? i18n.t("novel.review.notifications.openedChapter", { page }) : i18n.t("review.notifications.openedPage", { page }))
      : (novelMode ? i18n.t("novel.review.notifications.openFailed", { page }) : i18n.t("review.notifications.openFailed", { page })),
  )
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

export async function executeReviewItemAction(params: {
  id: string
  action: string
  project: Pick<NonNullable<ReviewWikiState["project"]>, "path"> | null
  items: ReviewStoreState["items"]
  setFileTree: ReviewWikiState["setFileTree"]
  resolveItem: ReviewStoreState["resolveItem"]
  t: TFunction
  preservePlainAction?: boolean
}): Promise<void> {
  const { id, action, project, items, setFileTree, resolveItem, t, preservePlainAction = false } = params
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
      useWikiStore.getState().bumpDataVersion()
      resolveItem(id, novelMode ? i18n.t("novel.review.notifications.deleted") : i18n.t("review.notifications.deleted"))
    } catch (err) {
      console.error("Failed to delete file:", err)
      resolveItem(id, novelMode ? i18n.t("novel.review.notifications.deleteFailed") : i18n.t("review.notifications.deleteFailed"))
    }
  } else if ((action.startsWith("__create_page__:") || actionLooksLikeCreate(action)) && project) {
    await resolveCreatePageAction({ id, action, pp, novelMode, items, setFileTree, resolveItem })
  } else {
    resolveItem(
      id,
      preservePlainAction
        ? action
        : i18n.t(novelMode ? "novel.review.fallbacks.genericActionLabel" : "review.fallbacks.genericActionLabel"),
    )
  }
}

export function exportReviewEvidenceChain(allReviewResults: NovelReviewResult[]): void {
  try {
    const findings = allReviewResults.map((r, i) => ({
      type: (r.type as string) || "quality",
      subtype: "consistency_mechanical" as const,
      severity: (r.severity as "info" | "warning" | "critical") || "info",
      ref: `review:${i}`,
      message: r.message,
      chapter: 0,
    }))
    const exported = exportEvidenceChainForReview({
      findings: findings as never,
      pretty: true,
    })
    void navigator.clipboard?.writeText(exported.json)
  } catch (err) {
    logger.warn("ReviewViewHelpers", "exportReviewEvidenceChain failed", { error: toErrorMessage(err) })
  }
}

export async function runNovelReviewAction(params: {
  project: ReviewWikiState["project"]
  selectedReviewFilePath: string
  selectedFile: string | null
  fileContent: string
  dimensionKey?: SixReviewDimensionKey
  workflowConfig?: WorkflowConfig | null
  t: TFunction
  loadReviewHistory: () => Promise<void>
  setReviewActionError: (msg: string | null) => void
}): Promise<void> {
  const {
    project,
    selectedReviewFilePath,
    selectedFile,
    fileContent,
    dimensionKey,
    workflowConfig,
    t,
    loadReviewHistory,
    setReviewActionError,
  } = params
  const reviewFilePath = selectedReviewFilePath || selectedFile
  if (!project || !reviewFilePath) return
  setReviewActionError(null)
  try {
    const reviewFileContent = reviewFilePath === selectedFile ? fileContent : await readFile(reviewFilePath)
    if (!reviewFileContent.trim()) return
    if (dimensionKey) {
      await startSixDimensionReviewRun({
        fileContent: reviewFileContent,
        projectPath: project.path,
        selectedFile: reviewFilePath,
        t,
        onHistorySaved: loadReviewHistory,
        dimensionKey,
        ...(workflowConfig !== undefined ? { workflowConfig } : {}),
      })
      return
    }
    await startNovelReviewRun({
      fileContent: reviewFileContent,
      projectPath: project.path,
      selectedFile: reviewFilePath,
      t,
      onHistorySaved: loadReviewHistory,
    })
  } catch (err) {
    setReviewActionError(formatOperationError(t, err))
  }
}

export async function openNovelReviewChapterAction(params: {
  project: ReviewWikiState["project"]
  chapterNumber: number
  t: TFunction
  setReviewActionError: (msg: string | null) => void
  setSelectedFile: ReviewWikiState["setSelectedFile"]
  setFileContent: ReviewWikiState["setFileContent"]
  setActiveView: ReviewWikiState["setActiveView"]
}): Promise<void> {
  const {
    project,
    chapterNumber,
    t,
    setReviewActionError,
    setSelectedFile,
    setFileContent,
    setActiveView,
  } = params
  if (!project) return
  setReviewActionError(null)
  try {
    const chapterPath = await findChapterFileByNumber(project.path, chapterNumber)
    if (!chapterPath) {
      setReviewActionError(t("novel.review.chapterNotFound", { chapter: chapterNumber }))
      return
    }
    const content = await readFile(chapterPath)
    setSelectedFile(chapterPath)
    setFileContent(content)
    setActiveView("wiki")
  } catch (err) {
    setReviewActionError(formatOperationError(t, err))
  }
}

export type ReviewHistoryPathRef = RefObject<string | undefined>
