import { useState, useMemo, useCallback, useEffect, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { loadSnapshot, listSnapshots } from "@/lib/novel/chapter"
import { getTopEmotionalDebt, loadEmotionLedger } from "@/lib/novel/character"
import { loadNovelSessionStatus, saveNovelSessionStatus, updateChaseDebtStatus, subscribeStatusJson } from "@/lib/novel/control-plane"
import { runFactCheck, analyzeForeshadowingDebt, loadForeshadowingTracker } from "@/lib/novel/memory"
import { resolveDefaultModel } from "@/lib/novel/tools"
import type { ChapterSnapshot } from "@/lib/novel/chapter"
import type { EmotionLedgerEntry } from "@/lib/novel/character"
import type { ChaseDebt, ChaseDebtEvent } from "@/lib/novel/control-plane"
import type { FactCheckReport, ForeshadowingDebtReport } from "@/lib/novel/memory"
import { readFile } from "@/commands/fs"
import {
  AlertTriangle,
  AlertOctagon,
  Info,
  ShieldAlert,
  ChevronDown,
  ChevronRight,
  Loader2,
} from "lucide-react"
import { searchWiki } from "@/lib/search"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { DEBT_LEVEL_LABEL_KEYS, DashSeverity, DashItem, RewriteDialogState, extractChapterNumberFromTargetPath, formatDashItemDetail, mapFactCheckSeverity, mapLintSeverity, mapReviewSeverity } from "./dashboard-items"
import { DebtBoardView } from "./debt-board-view"
import { DoctorPanel } from "./doctor-panel"
import { TextTransformPreviewDialog } from "@/components/novel/text-transform-preview-dialog"
import { MeterBar, StatusChip } from "@/components/ui/status-visuals"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { streamChatManaged } from "@/lib/llm-stream"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import {
  applyDashboardRewriteToMarkdown,
  buildFactCheckInsertMessages,
  buildDashboardRewriteMessages,
  buildDashboardIssueId,
  createEmptyDashboardIssueState,
  findChapterSelectionByEvidence,
  loadDashboardIssueState,
  parseFactCheckInsertPlan,
  restoreDashboardRewriteInMarkdown,
  saveDashboardIssueState,
} from "@/lib/dashboard-issue-actions"
import type { DashboardIssueRewriteBackup, DashboardIssueState } from "@/lib/dashboard-issue-actions"
import { logger, toErrorMessage } from "@/lib/utils"
import { safeUnlisten } from "@/lib/safe-unlisten"
import {
  formatLockedRewriteFailure,
  isAllowedFindingTargetPath,
  runLockedChapterRewrite,
  sanitizeRewriteError,
  syncSelectedEditorAfterRewrite,
  useRewriteLifecycleGuard,
} from "@/components/review/review-rewrite-io"

const SEVERITY_CONFIG: Record<DashSeverity, { icon: typeof AlertTriangle; labelKey: string; color: string; bgColor: string; dotClass: string }> = {
  blocking: { icon: AlertOctagon, labelKey: "dashboard.severity.blocking", color: "text-destructive", bgColor: "border-destructive/30 bg-destructive/5", dotClass: "bg-destructive" },
  high: { icon: ShieldAlert, labelKey: "dashboard.severity.high", color: "text-warning-foreground", bgColor: "border-warning/30 bg-warning/5", dotClass: "bg-warning" },
  medium: { icon: AlertTriangle, labelKey: "dashboard.severity.medium", color: "text-warning-foreground", bgColor: "border-warning/20 bg-warning/5", dotClass: "bg-warning" },
  low: { icon: Info, labelKey: "dashboard.severity.low", color: "text-muted-foreground", bgColor: "border-border bg-muted/30", dotClass: "bg-muted-foreground" },
}

interface DashboardViewProps {
  headerActions?: ReactNode
}

export interface ChapterEcgPoint {
  chapter: number
  emotion: number
  foreshadowing: number
}

/** 章节心电图纯算子：情绪=TopN债务history delta按章求和；伏笔=未回收埋设+推进事件按章计数。 */
export function buildChapterEcg(
  debtItems: ReadonlyArray<{ plantedChapter: number; lastAdvancedChapter?: number }>,
  emotionDebts: ReadonlyArray<{ history: ReadonlyArray<{ chapter: number; delta: number; reason?: string }> }>,
  chapterCount: number,
): ChapterEcgPoint[] {
  const count = Math.max(Math.floor(chapterCount), 0)
  if (count === 0) return []
  const emotionByChapter = new Map<number, number>()
  for (const entry of emotionDebts) {
    for (const h of entry.history ?? []) {
      if (h.chapter >= 1 && h.chapter <= count) {
        emotionByChapter.set(h.chapter, (emotionByChapter.get(h.chapter) ?? 0) + h.delta)
      }
    }
  }
  const foreByChapter = new Map<number, number>()
  for (const item of debtItems) {
    if (item.plantedChapter >= 1 && item.plantedChapter <= count) {
      foreByChapter.set(item.plantedChapter, (foreByChapter.get(item.plantedChapter) ?? 0) + 1)
    }
    if (item.lastAdvancedChapter !== undefined && item.lastAdvancedChapter >= 1 && item.lastAdvancedChapter <= count) {
      foreByChapter.set(item.lastAdvancedChapter, (foreByChapter.get(item.lastAdvancedChapter) ?? 0) + 1)
    }
  }
  return Array.from({ length: count }, (_, i) => ({
    chapter: i + 1,
    emotion: emotionByChapter.get(i + 1) ?? 0,
    foreshadowing: foreByChapter.get(i + 1) ?? 0,
  }))
}

interface DashCardArticleProps {
  item: DashItem
  config: (typeof SEVERITY_CONFIG)[DashSeverity]
  onOpen: () => void
  actionBar: React.ReactNode
  t: ReturnType<typeof useTranslation>["t"]
}

function DashCardArticle({ item, config, onOpen, actionBar, t }: DashCardArticleProps) {
  return (
    <article
      className={`group rounded-lg border p-2 text-sm transition-[border-color,background-color,box-shadow] duration-150 hover:border-primary/60 hover:elevation-1 ${config.bgColor}`}
      data-dash-card={item.id}
    >
      <button
        type="button"
        data-dash-open={item.id}
        onClick={onOpen}
        aria-label={`${item.message} (${t(formatDashItemDetail(item), item.detail)})`}
        className="block w-full cursor-pointer rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      >
        <span className="flex items-center gap-2">
          <span className={`inline-block h-1.5 w-1.5 rounded-full ${config.dotClass}`} aria-hidden="true" />
          <span className="text-xs text-muted-foreground">
            [{item.source === "review" ? t("dashboard.source.review") : item.source === "lint" ? t("dashboard.source.lint") : t("dashboard.section.factCheck")}]
          </span>
          <StatusChip label={t(formatDashItemDetail(item), item.detail)} tone={item.severity === "low" ? "neutral" : item.severity === "medium" ? "warning" : "danger"} />
        </span>
        <span className="mt-1 block line-clamp-2 text-xs">{item.message}</span>
      </button>
      {(item.evidence || item.secondaryEvidence || item.suggestion) && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-muted-foreground">
            {t("dashboard.evidenceToggle")}
          </summary>
          {item.evidence && (
            <span className="mt-1 block text-left text-xs italic text-muted-foreground">
              {String.fromCharCode(0x300C)}{item.evidence}{String.fromCharCode(0x300D)}
            </span>
          )}
          {item.secondaryEvidence && (
            <p className="mt-1 text-xs text-muted-foreground">
              {String.fromCharCode(0x300C)}{item.secondaryEvidence}{String.fromCharCode(0x300D)}
            </p>
          )}
          {item.suggestion && (
            <p className="mt-1 text-xs text-success-foreground">{item.suggestion}</p>
          )}
        </details>
      )}
      {actionBar}
    </article>
  )
}

type DashboardTranslate = ReturnType<typeof useTranslation>["t"]

type DashboardResolvedTarget = { path: string; content: string } | { rejectedDisallowed: true } | null

function deriveDashboardGroups(
  reviewRun: ReturnType<typeof useWikiStore.getState>["reviewRun"],
  lintRun: ReturnType<typeof useWikiStore.getState>["lintRun"],
  factReport: FactCheckReport | null,
  ignored: Record<string, boolean>,
) {
  const dashItems: DashItem[] = []
  if (reviewRun?.results) {
    for (const r of reviewRun.results) {
      dashItems.push({
        id: buildDashboardIssueId(["review", reviewRun.filePath, r.type, r.message, r.evidence]),
        severity: mapReviewSeverity(r.severity),
        source: "review",
        message: r.message,
        detail: r.type,
        evidence: r.evidence,
        suggestion: r.suggestion,
        targetPath: reviewRun.filePath,
      })
    }
  }
  if (lintRun?.results) {
    for (const r of lintRun.results) {
      dashItems.push({
        id: buildDashboardIssueId(["lint", r.page, r.type, r.detail]),
        severity: mapLintSeverity(r.severity),
        source: "lint",
        message: r.detail,
        detail: r.page,
        suggestion: r.detail,
        targetPath: r.page,
      })
    }
  }
  if (factReport?.results) {
    for (const r of factReport.results) {
      dashItems.push({
        id: buildDashboardIssueId(["factcheck", r.type, r.chapters[0], r.chapters[1], r.evidenceA, r.evidenceB]),
        severity: mapFactCheckSeverity(r.severity),
        source: "factcheck",
        message: r.message,
        detail: r.type,
        evidence: r.evidenceB,
        secondaryEvidence: r.evidenceA,
        suggestion: r.suggestion,
        targetChapterNumber: r.chapters[1],
      })
    }
  }
  const items = dashItems
    .filter((item) => !ignored[item.id])
    .sort((a, b) => {
      const order: Record<string, number> = { blocking: 0, high: 1, medium: 2, low: 3 }
      return order[a.severity] - order[b.severity]
    })
  const grouped: Record<DashSeverity, DashItem[]> = { blocking: [], high: [], medium: [], low: [] }
  for (const item of items) grouped[item.severity].push(item)
  const visibleFactItems = items.filter((item) => item.source === "factcheck")
  return { items, grouped, visibleFactItems }
}

async function resolveDashboardTargetPath(
  projectPath: string,
  item: DashItem,
  onlyAllowedChapterPaths = false,
): Promise<DashboardResolvedTarget> {
  const pp = normalizePath(projectPath)
  const candidates: string[] = []
  if (item.targetPath) {
    const targetPath = normalizePath(item.targetPath)
    if (targetPath.includes("/wiki/")) {
      candidates.push(targetPath)
    } else {
      candidates.push(`${pp}/wiki/${targetPath}`)
      if (!targetPath.endsWith(".md")) {
        candidates.push(`${pp}/wiki/${targetPath}.md`)
      }
    }
  } else if (item.targetChapterNumber) {
    const results = await searchWiki(pp, `chapter_number:${item.targetChapterNumber}`).catch((err) => { logger.warn("DashboardView", "searchWiki by targetChapterNumber failed", { error: toErrorMessage(err) }); return [] })
    candidates.push(...results.map((result) => normalizePath(result.path)))
  }

  if (item.targetPath) {
    const chapterNumber = extractChapterNumberFromTargetPath(item.targetPath)
    if (chapterNumber !== null) {
      const results = await searchWiki(pp, `chapter_number:${chapterNumber}`).catch((err) => { logger.warn("DashboardView", "searchWiki by extracted chapterNumber failed", { error: toErrorMessage(err) }); return [] })
      candidates.push(...results.map((result) => normalizePath(result.path)))
    }
    const stem = getFileStem(item.targetPath).trim()
    if (stem) {
      const results = await searchWiki(pp, stem).catch((err) => { logger.warn("DashboardView", "searchWiki by stem failed", { stem, error: toErrorMessage(err) }); return [] })
      candidates.push(...results.map((result) => normalizePath(result.path)))
    }
  }

  let sawAllowed = false
  let sawDisallowed = false
  for (const candidate of candidates) {
    if (onlyAllowedChapterPaths && !isAllowedFindingTargetPath(pp, candidate)) {
      sawDisallowed = true
      logger.warn("DashboardView", "resolveDashboardTargetPath rejected disallowed candidate", { projectPath: pp, candidate })
      continue
    }
    sawAllowed = true
    try {
      const content = await readFile(candidate)
      return { path: candidate, content }
    } catch (err) {
      // S3-1: 候选逐个试读，失败记 warn 后试下一个（禁空 catch）。
      console.warn("[Dashboard] Skipping unreadable candidate:", candidate, toErrorMessage(err))
    }
  }
  return !sawAllowed && sawDisallowed ? { rejectedDisallowed: true } : null
}

function buildRewriteDialogInitialState(
  item: DashItem,
  resolved: { path: string; content: string },
  t: DashboardTranslate,
): RewriteDialogState {
  if (item.source === "factcheck") {
    return {
      mode: "insert_before",
      item,
      targetPath: resolved.path,
      anchor: null,
      sourceContent: t("dashboard.rewrite.factCheckPlaceholder"),
      candidateContent: "",
    }
  }
  const anchor = findChapterSelectionByEvidence(resolved.content, [item.evidence, item.secondaryEvidence])
  if (!anchor) {
    return { mode: "replace", item, targetPath: resolved.path, anchor: null, sourceContent: "", candidateContent: "" }
  }
  return { mode: "replace", item, targetPath: resolved.path, anchor, sourceContent: anchor.selection.text, candidateContent: "" }
}

function useDashboardDataEffects(params: {
  projectPath: string | undefined
  dataVersion: number
  setIssueState: (state: DashboardIssueState) => void
  setChapterCount: (count: number) => void
  setFactReport: (report: FactCheckReport | null) => void
  setDebtReport: (report: ForeshadowingDebtReport | null) => void
  setChaseDebts: (debts: ChaseDebt[]) => void
  setChaseDebtEvents: (events: ChaseDebtEvent[]) => void
  setEmotionDebts: (entries: EmotionLedgerEntry[]) => void
  setExtrasLoading: (loading: boolean) => void
}) {
  const {
    projectPath, dataVersion, setIssueState, setChapterCount, setFactReport,
    setDebtReport, setChaseDebts, setChaseDebtEvents, setEmotionDebts, setExtrasLoading,
  } = params

  useEffect(() => {
    if (!projectPath) {
      setIssueState(createEmptyDashboardIssueState())
      return
    }
    let cancelled = false
    loadDashboardIssueState(projectPath)
      .then((state) => {
        if (!cancelled) setIssueState(state)
      })
      .catch((err) => {
        logger.warn("DashboardView", "loadDashboardIssueState failed", { error: toErrorMessage(err) }); if (!cancelled) setIssueState(createEmptyDashboardIssueState())
      })
    return () => { cancelled = true }
  }, [projectPath, setIssueState])

  useEffect(() => {
    const activePath = useWikiStore.getState().project?.path
    if (!activePath) return
    let cancelled = false
    setExtrasLoading(true)
    ;(async () => {
      try {
        const snapshots: ChapterSnapshot[] = []
        const snapshotFiles = await listSnapshots(activePath)
        for (const file of snapshotFiles) {
          const snap = await loadSnapshot(activePath, file)
          if (snap) snapshots.push(snap)
        }
        if (cancelled) return
        setChapterCount(snapshots.length || 1)
        const fact = await runFactCheck(snapshots)
        if (!cancelled) setFactReport(fact)
        const store = await loadForeshadowingTracker(activePath)
        const debt = analyzeForeshadowingDebt(store, snapshots.length || 1)
        if (!cancelled) setDebtReport(debt)
        // TASK-302: chase_debt 为 additive-optional 字段，旧 status.json 无此字段时容忍缺失。
        const status = await loadNovelSessionStatus(activePath)
        if (!cancelled) {
          setChaseDebts(status?.chase_debt?.debts ?? [])
          setChaseDebtEvents(status?.chase_debt?.debt_events ?? [])
        }
        const ledger = await loadEmotionLedger(activePath)
        if (!cancelled) setEmotionDebts(getTopEmotionalDebt(ledger, 5))
      } catch (err) {
        console.error("[Dashboard] Failed to load extras:", toErrorMessage(err))
      } finally {
        if (!cancelled) setExtrasLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [projectPath, dataVersion, setChapterCount, setChaseDebtEvents, setChaseDebts, setDebtReport, setEmotionDebts, setExtrasLoading, setFactReport])

  // 架构-1（30 号审计）：status.json 真源跨进程监听（novel-status-changed）
  useEffect(() => {
    const pp = projectPath ? normalizePath(projectPath) : null
    if (!pp) return
    if (typeof subscribeStatusJson !== "function") return
    let disposed = false
    let unlisten: (() => void) | undefined
    void subscribeStatusJson(pp, (status) => {
      if (disposed) return
      setChaseDebts(status?.chase_debt?.debts ?? [])
      setChaseDebtEvents(status?.chase_debt?.debt_events ?? [])
    }).then((un) => {
      if (disposed) safeUnlisten(un)
      else unlisten = un
    }).catch((err) => {
      logger.warn("DashboardView", "subscribeStatusJson failed", { error: toErrorMessage(err) })
    })
    return () => {
      disposed = true
      safeUnlisten(unlisten)
    }
  }, [projectPath, setChaseDebtEvents, setChaseDebts])
}

function applyDashboardRewriteWithAnchorFallback(
  latestMarkdown: string,
  dialog: RewriteDialogState,
  anchor: NonNullable<RewriteDialogState["anchor"]>,
): string | null {
  const direct = applyDashboardRewriteToMarkdown(latestMarkdown, anchor, dialog.candidateContent)
  if (direct) return direct
  const refreshedAnchor = findChapterSelectionByEvidence(latestMarkdown, [dialog.sourceContent, anchor.evidence])
  if (!refreshedAnchor) return null
  return applyDashboardRewriteToMarkdown(latestMarkdown, refreshedAnchor, dialog.candidateContent)
}

async function runDashboardAiRewriteHelper(params: {
  projectPath: string | undefined
  item: DashItem
  isWriteInFlight: () => boolean
  createCancelCheck: (projectPath: string) => () => boolean
  resolveTarget: (item: DashItem, onlyAllowedChapterPaths?: boolean) => Promise<DashboardResolvedTarget>
  t: DashboardTranslate
  showAiRewriteAlert: (msg: string) => void
  setRewriteBusyId: React.Dispatch<React.SetStateAction<string | null>>
  setRewriteError: (err: string | null) => void
  setRewriteDialog: React.Dispatch<React.SetStateAction<RewriteDialogState | null>>
}) {
  const { projectPath, item, isWriteInFlight, createCancelCheck, resolveTarget, t, showAiRewriteAlert, setRewriteBusyId, setRewriteError, setRewriteDialog } = params
  if (!projectPath) {
    showAiRewriteAlert(t("dashboard.rewrite.alertNoProject"))
    return
  }
  if (isWriteInFlight()) return
  const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
  if (!hasUsableLlm(llmConfig)) {
    showAiRewriteAlert(t("dashboard.rewrite.alertNoModel"))
    return
  }
  const isCancelled = createCancelCheck(projectPath)
  const resolved = await resolveTarget(item, true)
  if (isCancelled()) return
  if (!resolved) {
    showAiRewriteAlert(t("dashboard.rewrite.alertNoChapter"))
    return
  }
  if ("rejectedDisallowed" in resolved || !isAllowedFindingTargetPath(projectPath, resolved.path)) {
    logger.warn("DashboardView", "runAiRewrite rejected disallowed target path", {
      projectPath,
      targetPath: "path" in resolved ? resolved.path : item.targetPath,
    })
    showAiRewriteAlert(t("review.rewriteReadTargetFailed"))
    return
  }

  const initialDialog = buildRewriteDialogInitialState(item, resolved, t)
  if (item.source !== "factcheck" && !initialDialog.anchor) {
    showAiRewriteAlert(t("dashboard.rewrite.alertNoAnchor"))
    return
  }

  setRewriteBusyId(item.id)
  setRewriteError(null)
  setRewriteDialog(initialDialog)
  let rawResponse = ""

  try {
    await streamChatManaged(
      llmConfig,
      item.source === "factcheck"
        ? buildFactCheckInsertMessages(item.detail, item.message, item.suggestion, item.secondaryEvidence, item.evidence, resolved.content)
        : buildDashboardRewriteMessages(item.message, item.suggestion, initialDialog.sourceContent),
      {
        onToken: (token) => {
          if (isCancelled()) return
          rawResponse += token
          if (item.source === "factcheck") return
          setRewriteDialog((current) =>
            !current || current.item.id !== item.id ? current : { ...current, candidateContent: current.candidateContent + token },
          )
        },
        onDone: () => {
          if (isCancelled()) return
          setRewriteDialog((current) => {
            if (!current || current.item.id !== item.id) return current
            if (item.source === "factcheck") {
              const plan = parseFactCheckInsertPlan(rawResponse)
              if (!plan) { setRewriteError(t("dashboard.rewrite.errorParsePlan")); return current }
              const anchor = findChapterSelectionByEvidence(resolved.content, [plan.anchorText])
              if (!anchor) { setRewriteError(t("dashboard.rewrite.errorNoInsertAnchor")); return current }
              return { ...current, anchor, sourceContent: anchor.selection.text, candidateContent: `${plan.insertText.trim()}\n${anchor.selection.text}` }
            }
            const nextContent = current.candidateContent.trim()
            if (nextContent.length === 0) { setRewriteError(t("dashboard.rewrite.errorEmptyCandidate")); return current }
            return { ...current, candidateContent: nextContent }
          })
          setRewriteBusyId(null)
        },
        onError: (error) => {
          if (isCancelled()) return
          // F-16 (CWE-532 / PAT-DC1-MSG-UI): both onError and catch paths strip sensitive tokens.
          const raw = toErrorMessage(error)
          console.error("[Dashboard] rewrite failed:", raw)
          setRewriteError(sanitizeRewriteError(raw) || t("dashboard.rewrite.errorFallback"))
          setRewriteBusyId(null)
        },
      }, undefined, undefined, { source: "DashboardView" },
    )
  } catch (err) {
    if (isCancelled()) return
    // F-16 (CWE-532 / PAT-DC1-MSG-UI): catch-path twin of onError above.
    const raw = toErrorMessage(err)
    console.error("[Dashboard] rewrite failed:", raw)
    setRewriteError(sanitizeRewriteError(raw) || t("dashboard.rewrite.errorFallback"))
    setRewriteBusyId(null)
  }
}

function useDashboardRewriteHandlers(params: {
  projectPath: string | undefined
  selectedFile: string | null
  issueState: DashboardIssueState
  rewriteBusyId: string | null
  rewriteError: string | null
  t: DashboardTranslate
  resolveDashboardItemTarget: (item: DashItem, onlyAllowedChapterPaths?: boolean) => Promise<DashboardResolvedTarget>
  persistIssueState: (nextState: DashboardIssueState) => Promise<void>
  showAiRewriteAlert: (msg: string) => void
  setRewriteBusyId: React.Dispatch<React.SetStateAction<string | null>>
  setRewriteError: (err: string | null) => void
  setRewriteDialog: React.Dispatch<React.SetStateAction<RewriteDialogState | null>>
  setSelectedFile: (file: string | null) => void
  setFileContent: (content: string) => void
  setActiveView: (view: ReturnType<typeof useWikiStore.getState>["activeView"]) => void
  setPendingEditorHighlight: (h: { path: string; text: string; nonce: number }) => void
  bumpDataVersion: () => void
}) {
  const {
    projectPath, selectedFile, issueState, rewriteBusyId, rewriteError, t,
    resolveDashboardItemTarget, persistIssueState, showAiRewriteAlert, setRewriteBusyId,
    setRewriteError, setRewriteDialog, setSelectedFile, setFileContent, setActiveView,
    setPendingEditorHighlight, bumpDataVersion,
  } = params

  const handleProjectSwitch = useCallback(() => {
    setRewriteDialog(null)
    setRewriteBusyId(null)
    setRewriteError(null)
  }, [setRewriteBusyId, setRewriteDialog, setRewriteError])
  const guard = useRewriteLifecycleGuard(projectPath ?? "", handleProjectSwitch)

  const runAiRewrite = useCallback(async (item: DashItem) => {
    await runDashboardAiRewriteHelper({
      projectPath, item, isWriteInFlight: guard.isWriteInFlight, createCancelCheck: guard.createCancelCheck,
      resolveTarget: resolveDashboardItemTarget, t, showAiRewriteAlert, setRewriteBusyId, setRewriteError, setRewriteDialog,
    })
  }, [guard, projectPath, resolveDashboardItemTarget, setRewriteBusyId, setRewriteDialog, setRewriteError, showAiRewriteAlert, t])

  const handleApplyRewrite = useCallback(async (dialog: RewriteDialogState) => {
    /* v8 ignore next */
    if (!projectPath || rewriteBusyId === dialog.item.id || rewriteError || !dialog.candidateContent.trim() || !dialog.anchor) return
    const itemId = dialog.item.id
    const anchor = dialog.anchor
    const lock = guard.acquireWriteLock(projectPath)
    if (!lock) return
    setRewriteBusyId(itemId)
    try {
      const outcome = await runLockedChapterRewrite({
        projectPath,
        targetPath: dialog.targetPath,
        logTag: "DashboardView",
        action: "applyRewrite",
        isCancelled: lock.isCancelled,
        transform: (latestMarkdown) => {
          const nextMarkdown = applyDashboardRewriteWithAnchorFallback(latestMarkdown, dialog, anchor)
          return nextMarkdown ? { ok: true, markdown: nextMarkdown, data: undefined } : { ok: false, silent: true }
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
        selectedFile, targetPath: dialog.targetPath, markdown: outcome.markdown,
        highlightText: dialog.candidateContent, setFileContent, setPendingEditorHighlight,
      })
      const backup: DashboardIssueRewriteBackup = {
        itemId, targetPath: dialog.targetPath, evidence: anchor.evidence,
        originalText: dialog.sourceContent, replacementText: dialog.candidateContent,
        updatedAt: new Date().toISOString(),
      }
      await persistIssueState({ ...issueState, rewrites: { ...issueState.rewrites, [itemId]: backup } })
      if (lock.isCancelled()) return
      setRewriteError(null)
      setRewriteDialog(null)
    } finally {
      lock.release()
      if (!lock.isCancelled()) setRewriteBusyId((current) => (current === itemId ? null : current))
    }
  }, [bumpDataVersion, guard, issueState, persistIssueState, projectPath, rewriteBusyId, rewriteError, selectedFile, setFileContent, setPendingEditorHighlight, setRewriteBusyId, setRewriteDialog, setRewriteError, t])

  const handleRegenerateRewrite = useCallback(async (item: DashItem) => {
    setRewriteError(null)
    await runAiRewrite(item)
  }, [runAiRewrite, setRewriteError])

  const handleRestoreRewrite = useCallback(async (item: DashItem, backup: DashboardIssueRewriteBackup) => {
    if (!projectPath || rewriteBusyId === item.id) return
    const lock = guard.acquireWriteLock(projectPath)
    if (!lock) return
    setRewriteBusyId(item.id)
    try {
      const outcome = await runLockedChapterRewrite({
        projectPath,
        targetPath: backup.targetPath,
        logTag: "DashboardView",
        action: "restoreRewrite",
        isCancelled: lock.isCancelled,
        transform: (latestMarkdown) => {
          const restoredMarkdown = restoreDashboardRewriteInMarkdown(latestMarkdown, backup)
          return restoredMarkdown ? { ok: true, markdown: restoredMarkdown, data: undefined } : { ok: false, silent: true }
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
        selectedFile, targetPath: backup.targetPath, markdown: outcome.markdown,
        highlightText: backup.originalText, setFileContent, setPendingEditorHighlight,
      })
      const { [item.id]: _removed, ...rest } = issueState.rewrites
      await persistIssueState({ ...issueState, rewrites: rest })
    } finally {
      lock.release()
      if (!lock.isCancelled()) setRewriteBusyId((current) => (current === item.id ? null : current))
    }
  }, [bumpDataVersion, guard, issueState, persistIssueState, projectPath, rewriteBusyId, selectedFile, setFileContent, setPendingEditorHighlight, setRewriteBusyId, showAiRewriteAlert, t])

  const handleViewRewrite = useCallback(async (backup: DashboardIssueRewriteBackup) => {
    if (!projectPath) return
    if (!isAllowedFindingTargetPath(projectPath, backup.targetPath)) {
      logger.warn("DashboardView", "viewRewrite rejected disallowed target path", {
        projectPath, targetPath: backup.targetPath,
      })
      showAiRewriteAlert(t("review.rewriteReadTargetFailed"))
      return
    }
    const isCancelled = guard.createCancelCheck(projectPath)
    const latestMarkdown = await readFile(backup.targetPath).catch((err) => { logger.warn("DashboardView", "readFile before viewRewrite failed", { path: backup.targetPath, error: toErrorMessage(err) }); return "" })
    if (isCancelled() || !latestMarkdown) return

    setSelectedFile(backup.targetPath)
    setFileContent(latestMarkdown)
    setActiveView("wiki")
    setPendingEditorHighlight({ path: backup.targetPath, text: backup.replacementText, nonce: Date.now() })
  }, [guard, projectPath, setActiveView, setFileContent, setPendingEditorHighlight, setSelectedFile, showAiRewriteAlert, t])

  return { runAiRewrite, handleApplyRewrite, handleRegenerateRewrite, handleRestoreRewrite, handleViewRewrite }
}

function DashboardHeaderBar({
  t,
  items,
  grouped,
  headerActions,
}: {
  t: DashboardTranslate
  items: DashItem[]
  grouped: Record<DashSeverity, DashItem[]>
  headerActions?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-y-1 border-b px-4 py-3">
      <h2 className="min-w-0 truncate text-sm font-semibold">{t("dashboard.title")}</h2>
      <div className="flex flex-wrap items-center gap-3">
        {items.length > 0 && (
          <div className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
            <span className="flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full bg-destructive" aria-hidden="true" />{grouped.blocking.length} {t("dashboard.severity.blocking")}</span>
            <span className="flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />{grouped.high.length} {t("dashboard.severity.high")}</span>
            <span className="flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />{grouped.medium.length} {t("dashboard.severity.medium")}</span>
            <span className="flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full bg-muted-foreground" aria-hidden="true" />{grouped.low.length} {t("dashboard.severity.low")}</span>
          </div>
        )}
        {headerActions}
      </div>
      {items.length > 0 && (
        <div className="flex w-full flex-wrap gap-x-3 gap-y-1" data-testid="dashboard-severity-rail">
          {(["blocking", "high", "medium", "low"] as const).map((severity) => (
            <MeterBar key={severity} label={t(`dashboard.severity.${severity}`)} value={grouped[severity].length} max={items.length} />
          ))}
        </div>
      )}
    </div>
  )
}

function DashboardChapterEcgSection({
  t,
  debtReport,
  emotionDebts,
  chapterCount,
}: {
  t: DashboardTranslate
  debtReport: ForeshadowingDebtReport | null
  emotionDebts: EmotionLedgerEntry[]
  chapterCount: number
}) {
  const points = buildChapterEcg(debtReport?.items ?? [], emotionDebts, chapterCount)
  const hasSignal = points.some((p) => p.emotion !== 0 || p.foreshadowing !== 0)
  if (points.length < 2 || !hasSignal) return null
  const W = 560; const H = 150; const ML = 8; const MR = 8; const MT = 10; const MB = 20
  const innerW = W - ML - MR; const innerH = H - MT - MB
  const x = (ch: number) => ML + ((ch - 1) / Math.max(points.length - 1, 1)) * innerW
  const maxAbsEmo = Math.max(...points.map((p) => Math.abs(p.emotion)), 1e-9)
  const maxFore = Math.max(...points.map((p) => p.foreshadowing), 1e-9)
  const zeroY = MT + innerH / 2
  const emoY = (v: number) => zeroY - (v / maxAbsEmo) * (innerH / 2)
  const foreY = (v: number) => MT + innerH - (v / maxFore) * innerH
  const emoLine = points.map((p) => `${x(p.chapter)},${emoY(p.emotion).toFixed(1)}`).join(" ")
  const emoArea = `${ML},${zeroY.toFixed(1)} ${emoLine} ${x(points.length)},${zeroY.toFixed(1)}`
  const foreLine = points.map((p) => `${x(p.chapter)},${foreY(p.foreshadowing).toFixed(1)}`).join(" ")

  return (
    <div className="border-t p-3" data-testid="chapter-ecg">
      <div className="mb-1 flex items-center gap-2">
        <h3 className="text-sm font-medium">{t("dashboard.section.chapterEcg")}</h3>
        <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--success)" }} aria-hidden="true" />{t("dashboard.ecg.emotionLegend")}</span>
          <span className="flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--warning)" }} aria-hidden="true" />{t("dashboard.ecg.foreshadowingLegend")}</span>
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="chapter-ecg">
        <line x1={ML} y1={zeroY} x2={W - MR} y2={zeroY} stroke="currentColor" strokeOpacity={0.2} />
        <polygon points={emoArea} fill="var(--success)" fillOpacity={0.18} />
        <polyline points={emoLine} fill="none" stroke="var(--success)" strokeWidth={2} data-testid="chapter-ecg-emotion" />
        <polyline points={foreLine} fill="none" stroke="var(--warning)" strokeWidth={2} strokeDasharray="5 3" data-testid="chapter-ecg-foreshadowing" />
        <text x={ML} y={H - 6} fontSize={10} fill="currentColor" opacity={0.6}>{t("dashboard.ecg.chapter", { chapter: 1 })}</text>
        <text x={W - MR} y={H - 6} fontSize={10} fill="currentColor" opacity={0.6} textAnchor="end">{t("dashboard.ecg.chapter", { chapter: points.length })}</text>
      </svg>
    </div>
  )
}

function DashboardDebtAndFactSection({
  t,
  factReport,
  visibleFactItems,
  debtReport,
}: {
  t: DashboardTranslate
  factReport: FactCheckReport | null
  visibleFactItems: DashItem[]
  debtReport: ForeshadowingDebtReport | null
}) {
  return (
    <>
      {factReport && visibleFactItems.length > 0 && (
        <div className="border-t p-3">
          <div className="mb-2 flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">{t("dashboard.section.factCheck")}</h3>
            <span className="ml-auto text-xs tabular-nums text-muted-foreground">
              {factReport.checkedChapterCount} {t("dashboard.section.chapters")}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">{t("dashboard.section.factCheckHint")}</p>
        </div>
      )}
      {debtReport && debtReport.totalUnresolved > 0 && (
        <div className="border-t p-3">
          <div className="mb-2 flex items-center gap-2">
            <AlertOctagon className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">{t("dashboard.section.foreshadowingDebt")}</h3>
            <span className="ml-auto text-xs tabular-nums text-muted-foreground">
              {t("dashboard.section.debtScore")}: {debtReport.debtScore}/100
            </span>
          </div>
          <div className="mb-2 flex gap-2 text-xs">
            <span className="flex items-center gap-1 text-destructive"><span className="inline-block h-1.5 w-1.5 rounded-full bg-destructive" aria-hidden="true" />{debtReport.criticalCount} {t(DEBT_LEVEL_LABEL_KEYS.critical)}</span>
            <span className="flex items-center gap-1 text-warning-foreground"><span className="inline-block h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />{debtReport.warningCount} {t(DEBT_LEVEL_LABEL_KEYS.warning)}</span>
          </div>
          {debtReport.items.filter((item) => item.debtLevel !== "normal").map((item) => (
            <div key={item.name} className="mb-1 rounded-md border bg-muted/30 p-2 text-xs">
              <div className="flex items-center gap-2">
                <span className={item.debtLevel === "critical" ? "text-destructive" : "text-warning-foreground"}>
                  [{item.debtLevel === "critical" ? t(DEBT_LEVEL_LABEL_KEYS.critical) : t(DEBT_LEVEL_LABEL_KEYS.warning)}]
                </span>
                <span>{item.name}</span>
              </div>
              <p className="text-muted-foreground">
                {item.status === "planted"
                  ? t("dashboard.debt.plantedAgo", { chapter: item.plantedChapter, since: item.chaptersSincePlanted })
                  : t("dashboard.debt.advancedAgo", { chapter: item.lastAdvancedChapter, since: item.chaptersSinceAdvanced })}
              </p>
              <p className="text-muted-foreground">{item.description}</p>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

function DashboardItemActionBar({
  item,
  rewriteBackup,
  isRewriting,
  t,
  onEdit,
  onRewrite,
  onViewRewrite,
  onRestoreRewrite,
  onIgnore,
}: {
  item: DashItem
  rewriteBackup?: DashboardIssueRewriteBackup
  isRewriting: boolean
  t: DashboardTranslate
  onEdit: (item: DashItem) => void
  onRewrite: (item: DashItem) => void
  onViewRewrite: (backup: DashboardIssueRewriteBackup) => void
  onRestoreRewrite: (item: DashItem, backup: DashboardIssueRewriteBackup) => void
  onIgnore: (item: DashItem) => void
}) {
  const btnCls = "inline-flex min-h-6 items-center rounded-md border border-border px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button type="button" onClick={(e) => { e.stopPropagation(); onEdit(item) }} className={`${btnCls} gap-1`}>
        {t("dashboard.actions.edit")}
      </button>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onRewrite(item) }}
        disabled={isRewriting}
        aria-label={isRewriting ? t("dashboard.actions.rewriting") : t("dashboard.actions.aiRewrite")}
        className={`${btnCls} gap-1 disabled:cursor-not-allowed disabled:opacity-50`}
      >
        {isRewriting && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
        {isRewriting ? t("dashboard.actions.rewriting") : t("dashboard.actions.aiRewrite")}
      </button>
      {rewriteBackup ? <button type="button" onClick={(e) => { e.stopPropagation(); onViewRewrite(rewriteBackup) }} className={btnCls}>{t("dashboard.actions.viewRewrite")}</button> : null}
      {rewriteBackup ? <button type="button" onClick={(e) => { e.stopPropagation(); onRestoreRewrite(item, rewriteBackup) }} className={btnCls}>{t("dashboard.actions.restore")}</button> : null}
      <button type="button" onClick={(e) => { e.stopPropagation(); onIgnore(item) }} className={btnCls}>{t("dashboard.actions.ignore")}</button>
    </div>
  )
}

function DashboardIssueGroupsList({
  t,
  noIssues,
  grouped,
  collapsed,
  toggleCollapse,
  renderDashCard,
}: {
  t: DashboardTranslate
  noIssues: boolean
  grouped: Record<DashSeverity, DashItem[]>
  collapsed: Record<string, boolean>
  toggleCollapse: (key: string) => void
  renderDashCard: (item: DashItem, config: (typeof SEVERITY_CONFIG)[DashSeverity], key: string) => ReactNode
}) {
  if (noIssues) {
    return (
      <EditorialEmptyState
        className="flex-1"
        surface="plain"
        icon={<Info className="h-5 w-5 text-success-foreground" />}
        title={t("dashboard.noIssues")}
        description={t("dashboard.noIssuesHint")}
      />
    )
  }
  return (
    <div className="flex flex-col gap-1 p-3">
      {(["blocking", "high", "medium", "low"] as DashSeverity[]).map((severity) => {
        const group = grouped[severity]
        if (group.length === 0) return null
        const config = SEVERITY_CONFIG[severity]
        const Icon = config.icon
        const isCollapsed = collapsed[severity]
        const panelId = `dash-panel-${severity}`
        return (
          <div key={severity} className="mb-2">
            <button
              type="button"
              className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${config.color}`}
              onClick={() => toggleCollapse(severity)}
              aria-expanded={!isCollapsed}
              aria-controls={panelId}
            >
              {isCollapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              <Icon className="h-4 w-4" />
              <span>{t(config.labelKey)}</span>
              <span className="ml-auto rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums">{group.length}</span>
            </button>
            <div id={panelId} role="region" aria-label={t(config.labelKey)} className="collapsible-panel mt-1" data-open={!isCollapsed}>
              <div>
                <div className="grid grid-cols-1 gap-2 pl-8 pt-1 xl:grid-cols-2">
                  {group.map((item) => renderDashCard(item, config, item.id))}
                </div>
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function DashboardRewriteDialogBox({
  t,
  rewriteDialog,
  rewriteBusyId,
  rewriteError,
  onApply,
  onRegenerate,
  onChangeCandidate,
  onClose,
}: {
  t: DashboardTranslate
  rewriteDialog: RewriteDialogState | null
  rewriteBusyId: string | null
  rewriteError: string | null
  onApply: (dialog: RewriteDialogState) => void
  onRegenerate: (item: DashItem) => void
  onChangeCandidate: (nextDialog: RewriteDialogState) => void
  onClose: () => void
}) {
  if (!rewriteDialog) return null
  const isBusy = rewriteBusyId === rewriteDialog.item.id
  return (
    <TextTransformPreviewDialog
      open
      title={t("dashboard.rewriteDialog.title")}
      description={rewriteError || (isBusy
        ? t("dashboard.rewriteDialog.generating")
        : rewriteDialog.mode === "insert_before"
          ? t("dashboard.rewriteDialog.insertBeforeDescription")
          : t("dashboard.rewriteDialog.description"))}
      sourceLabel={rewriteDialog.mode === "insert_before" ? t("dashboard.rewriteDialog.sourceAnchorLabel") : t("dashboard.rewriteDialog.sourceLabel")}
      candidateLabel={t("dashboard.rewriteDialog.candidateLabel")}
      sourceContent={rewriteDialog.sourceContent}
      candidateContent={rewriteDialog.candidateContent || (isBusy ? t("dashboard.rewriteDialog.generating") : "")}
      applyLabel={t("dashboard.rewriteDialog.apply")}
      secondaryActionLabel={t("dashboard.rewriteDialog.regenerate")}
      applyDisabled={Boolean(rewriteError) || isBusy || !(rewriteDialog.candidateContent.trim()) || (rewriteDialog.mode === "insert_before" && !rewriteDialog.anchor)}
      secondaryActionDisabled={isBusy}
      onApply={() => onApply(rewriteDialog)}
      onSecondaryAction={() => onRegenerate(rewriteDialog.item)}
      onCandidateContentChange={!rewriteError && !isBusy ? (content) => onChangeCandidate({ ...rewriteDialog, candidateContent: content }) : undefined}
      onClose={onClose}
    />
  )
}

async function settleDashboardChaseDebt(
  projectPath: string,
  debtId: string,
  newStatus: Parameters<typeof updateChaseDebtStatus>[2],
  chapterCount: number,
) {
  try {
    const status = await loadNovelSessionStatus(projectPath)
    if (!status) return
    const next = updateChaseDebtStatus(status, debtId, newStatus, chapterCount)
    if (next !== status) await saveNovelSessionStatus(projectPath, next)
  } catch (err) {
    console.error("[Dashboard] Settle debt failed:", toErrorMessage(err))
  }
}

function DashboardScrollBody({
  t,
  projectPath,
  noIssues,
  grouped,
  collapsed,
  toggleCollapse,
  renderDashCard,
  factReport,
  visibleFactItems,
  debtReport,
  emotionDebts,
  chaseDebts,
  chaseDebtEvents,
  chapterCount,
  extrasLoading,
}: {
  t: DashboardTranslate
  projectPath: string | undefined
  noIssues: boolean
  grouped: Record<DashSeverity, DashItem[]>
  collapsed: Record<string, boolean>
  toggleCollapse: (key: string) => void
  renderDashCard: (item: DashItem, config: (typeof SEVERITY_CONFIG)[DashSeverity], key: string) => ReactNode
  factReport: FactCheckReport | null
  visibleFactItems: DashItem[]
  debtReport: ForeshadowingDebtReport | null
  emotionDebts: EmotionLedgerEntry[]
  chaseDebts: ChaseDebt[]
  chaseDebtEvents: ChaseDebtEvent[]
  chapterCount: number
  extrasLoading: boolean
}) {
  return (
    <div className="flex flex-1 flex-col overflow-y-auto scroll-fade-y">
      <DashboardIssueGroupsList t={t} noIssues={noIssues} grouped={grouped} collapsed={collapsed} toggleCollapse={toggleCollapse} renderDashCard={renderDashCard} />
      <DashboardDebtAndFactSection t={t} factReport={factReport} visibleFactItems={visibleFactItems} debtReport={debtReport} />
      <DashboardChapterEcgSection t={t} debtReport={debtReport} emotionDebts={emotionDebts} chapterCount={chapterCount} />
      <DebtBoardView
        chaseDebts={chaseDebts}
        chaseDebtEvents={chaseDebtEvents}
        currentChapter={chapterCount}
        debtReport={debtReport}
        emotionDebts={emotionDebts}
        // 55 号设计 W1-5 (54④ 收尾): 结账回调——load → update → save 原子写链。
        onSettleDebt={(debtId, newStatus) => {
          const pp = projectPath ? normalizePath(projectPath) : null
          if (!pp) return
          return settleDashboardChaseDebt(pp, debtId, newStatus, chapterCount)
        }}
      />
      {/* 65 号 G2: 项目医生整链诊断（形态轴 F7 消费侧；只读） */}
      <DoctorPanel />
      {extrasLoading && (
        <div className="border-t p-3">
          <div className="space-y-2" role="status" aria-label={t("dashboard.section.loadingExtras")}>
            <div className="skeleton-bar h-4 w-3/4" />
            <div className="skeleton-bar h-4 w-1/2" />
            <div className="skeleton-bar h-4 w-2/3" />
          </div>
        </div>
      )}
    </div>
  )
}

function DashboardAlertBanner({
  t,
  alertMessage,
  onDismiss,
}: {
  t: DashboardTranslate
  alertMessage: string | null
  onDismiss: () => void
}) {
  if (!alertMessage) return null
  return (
    <div role="alert" className="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-xs text-destructive">
      {t("dashboard.rewriteAlertPrefix")}: {alertMessage}
      <button type="button" className="ml-2 rounded underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onDismiss}>
        {t("common.dismiss")}
      </button>
    </div>
  )
}

export function DashboardView({ headerActions }: DashboardViewProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const reviewRun = useWikiStore((s) => s.reviewRun)
  const lintRun = useWikiStore((s) => s.lintRun)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setPendingEditorHighlight = useWikiStore((s) => s.setPendingEditorHighlight)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ blocking: false, high: false, medium: false, low: true })
  const [factReport, setFactReport] = useState<FactCheckReport | null>(null)
  const [debtReport, setDebtReport] = useState<ForeshadowingDebtReport | null>(null)
  const [chapterCount, setChapterCount] = useState(1)
  const [chaseDebts, setChaseDebts] = useState<ChaseDebt[]>([])
  const [chaseDebtEvents, setChaseDebtEvents] = useState<ChaseDebtEvent[]>([])
  const [emotionDebts, setEmotionDebts] = useState<EmotionLedgerEntry[]>([])
  const [extrasLoading, setExtrasLoading] = useState(false)
  const [issueState, setIssueState] = useState<DashboardIssueState>(createEmptyDashboardIssueState())
  const [rewriteDialog, setRewriteDialog] = useState<RewriteDialogState | null>(null)
  const [rewriteBusyId, setRewriteBusyId] = useState<string | null>(null)
  const [rewriteError, setRewriteError] = useState<string | null>(null)
  const [alertMessage, setAlertMessage] = useState<string | null>(null)

  useDashboardDataEffects({
    projectPath: project?.path, dataVersion, setIssueState, setChapterCount, setFactReport,
    setDebtReport, setChaseDebts, setChaseDebtEvents, setEmotionDebts, setExtrasLoading,
  })

  const toggleCollapse = useCallback((key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])
  const persistIssueState = useCallback(async (nextState: DashboardIssueState) => {
    setIssueState(nextState)
    if (project?.path) await saveDashboardIssueState(project.path, nextState)
  }, [project?.path])
  const showAiRewriteAlert = useCallback((message: string) => { setAlertMessage(message) }, [])

  const resolveDashboardItemTarget = useCallback(async (item: DashItem, onlyAllowedChapterPaths = false) => {
    if (!project) return null
    return resolveDashboardTargetPath(project.path, item, onlyAllowedChapterPaths)
  }, [project])

  const openDashboardItem = useCallback(async (item: DashItem, highlight = false) => {
    const resolved = await resolveDashboardItemTarget(item)
    if (!resolved || "rejectedDisallowed" in resolved) return null
    setSelectedFile(resolved.path)
    setFileContent(resolved.content)
    setActiveView("wiki")
    if (highlight) {
      const anchor = findChapterSelectionByEvidence(resolved.content, [item.evidence, item.secondaryEvidence])
      if (anchor) setPendingEditorHighlight({ path: resolved.path, text: anchor.selection.text, nonce: Date.now() })
    }
    return resolved
  }, [resolveDashboardItemTarget, setActiveView, setFileContent, setPendingEditorHighlight, setSelectedFile])

  const handleOpenDashItem = useCallback(async (item: DashItem) => { await openDashboardItem(item, false) }, [openDashboardItem])
  const handleEditDashItem = useCallback(async (item: DashItem) => { await openDashboardItem(item, true) }, [openDashboardItem])
  const handleIgnoreDashItem = useCallback(async (item: DashItem) => {
    await persistIssueState({ ...issueState, ignored: { ...issueState.ignored, [item.id]: true } })
  }, [issueState, persistIssueState])

  const rewrite = useDashboardRewriteHandlers({
    projectPath: project?.path, selectedFile, issueState, rewriteBusyId, rewriteError, t,
    resolveDashboardItemTarget, persistIssueState, showAiRewriteAlert, setRewriteBusyId,
    setRewriteError, setRewriteDialog, setSelectedFile, setFileContent, setActiveView,
    setPendingEditorHighlight, bumpDataVersion,
  })

  const { items, grouped, visibleFactItems } = useMemo(
    () => deriveDashboardGroups(reviewRun, lintRun, factReport, issueState.ignored),
    [factReport, issueState.ignored, lintRun, reviewRun],
  )
  const noIssues = items.length === 0 && !reviewRun?.running && !lintRun?.running

  const renderDashCard = useCallback((item: DashItem, config: (typeof SEVERITY_CONFIG)[DashSeverity], key: string) => (
    <DashCardArticle
      key={key}
      item={item}
      config={config}
      onOpen={() => void handleOpenDashItem(item)}
      actionBar={(
        <DashboardItemActionBar
          item={item}
          rewriteBackup={issueState.rewrites[item.id]}
          isRewriting={rewriteBusyId === item.id}
          t={t}
          onEdit={(target) => void handleEditDashItem(target)}
          onRewrite={(target) => void rewrite.runAiRewrite(target)}
          onViewRewrite={(backup) => void rewrite.handleViewRewrite(backup)}
          onRestoreRewrite={(target, backup) => void rewrite.handleRestoreRewrite(target, backup)}
          onIgnore={(target) => void handleIgnoreDashItem(target)}
        />
      )}
      t={t}
    />
  ), [handleEditDashItem, handleIgnoreDashItem, handleOpenDashItem, issueState.rewrites, rewrite, rewriteBusyId, t])

  return (
    <div className="flex h-full flex-col">
      <DashboardHeaderBar t={t} items={items} grouped={grouped} headerActions={headerActions} />
      <DashboardScrollBody
        t={t}
        projectPath={project?.path}
        noIssues={noIssues}
        grouped={grouped}
        collapsed={collapsed}
        toggleCollapse={toggleCollapse}
        renderDashCard={renderDashCard}
        factReport={factReport}
        visibleFactItems={visibleFactItems}
        debtReport={debtReport}
        emotionDebts={emotionDebts}
        chaseDebts={chaseDebts}
        chaseDebtEvents={chaseDebtEvents}
        chapterCount={chapterCount}
        extrasLoading={extrasLoading}
      />
      <DashboardAlertBanner t={t} alertMessage={alertMessage} onDismiss={() => setAlertMessage(null)} />
      <DashboardRewriteDialogBox
        t={t}
        rewriteDialog={rewriteDialog}
        rewriteBusyId={rewriteBusyId}
        rewriteError={rewriteError}
        onApply={(dialog) => void rewrite.handleApplyRewrite(dialog)}
        onRegenerate={(item) => void rewrite.handleRegenerateRewrite(item)}
        onChangeCandidate={setRewriteDialog}
        onClose={() => {
          if (rewriteBusyId === rewriteDialog?.item.id) return
          setRewriteError(null)
          setRewriteDialog(null)
        }}
      />
    </div>
  )
}
