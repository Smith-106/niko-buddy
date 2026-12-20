import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { CheckCircle2, CircleAlert, Loader2 } from "lucide-react"
import { fileExists, readFile } from "@/commands/fs"
import { beginDraftConfirmation, cancelDraftConfirmation, discardChapterDraft, draftNeedsGateReview, getDraftGateStatus, listChapterDrafts, recoverInterruptedDrafts, resolveChapterDraftAdoptionTarget, writeDraft } from "@/lib/novel/chapter"
import { DRAFTS_DIR, adoptMainControlDraft } from "@/lib/novel/control-plane"
import { buildIngestActivity } from "@/lib/novel/pipeline"
import type { ChapterDraft, DraftGateStatus } from "@/lib/novel/control-plane"
import type { AcceptDraftIngestStatus } from "@/lib/novel/pipeline"
import { formatDraftAdoptNote } from "@/lib/novel/pipeline"
import { getChapterWriteCoordinator } from "@/components/layout/preview-panel-helpers"
import { ChapterDraftIngestGuidance } from "@/components/novel/chapter-draft-ingest-guidance"
import { DraftPreviewDiffDialog } from "@/components/novel/draft-preview-diff-dialog"
import { createDraftDialogGuard } from "@/components/novel/draft-dialog-guard"
import {
  DraftContinuationTrainingToggle,
  MainControlTrainingRulesPanel,
} from "@/components/novel/main-control-training-rules-panel"
import type { AgentActivityEvent } from "@/lib/agent/types"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"

const GATE_BADGE_KEYS: Record<DraftGateStatus, string> = {
  passed: "mainControl.draftGateBadgePassed",
  unassessed: "mainControl.draftGateBadgeUnassessed",
  blocked: "mainControl.draftGateBadgeBlocked",
  manual_review: "mainControl.draftGateBadgeManualReview",
  partial: "mainControl.draftGateBadgePartial",
}

const GATE_BADGE_CLASSES: Record<DraftGateStatus, string> = {
  passed: "border-success/40 bg-success/10 text-success-foreground",
  unassessed: "border-border bg-muted/50 text-muted-foreground",
  blocked: "border-destructive/40 bg-destructive/10 text-destructive",
  manual_review: "border-warning/40 bg-warning/10 text-warning-foreground",
  partial: "border-warning/40 bg-warning/15 text-warning-foreground",
}

function formatDraftCreatedAt(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ""
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleString("zh-CN", { hour12: false })
}

async function saveMergedHunkDraftRevision(
  projectPath: string,
  sourceDraft: ChapterDraft,
  mergedContent: string,
  onSaved: () => void,
): Promise<void> {
  await writeDraft(projectPath, sourceDraft.chapterName, mergedContent, {
    parentDraftId: sourceDraft.id,
    revisionRound: (sourceDraft.revisionRound ?? 0) + 1,
    sourceConversationId: sourceDraft.sourceConversationId,
  })
  onSaved()
}

/**
 * 主控 drafts 页签的「采纳」区块（F1a）。
 *
 * 两步确认原样保留（与 ChapterDraftDock 同一语义）：
 * 1. 点「采纳」只解析目标路径 + 探占用，持久化草稿 `confirming` 状态并展开确认面板——**不写正式章正文**；
 * 2. 点「确认采纳」才调 `adoptMainControlDraft({ confirmed: true })`，
 *    accept 通道默认经 `acceptChapterDraftWithLifecycle`（内部 `!confirmed` 抛错与五态落盘/失败回滚不动）。
 *
 * 采纳之后按设置回填记忆（顺序/降级分类归 accept-draft-with-ingest.ts），
 * 本组件将正文结果与回填结果一并显示。
 */
interface PendingAdopt {
  draft: ChapterDraft
  target: string
  occupied: boolean
}

export interface MainControlDraftAdoptBlockProps {
  readonly projectPath: string
  /** 当前选中的文件（同书同名草稿复用该路径，与 ChapterDraftDock 一致）。 */
  readonly selectedFile?: string | null
  /**
   * 记忆回填结果上报（RV-002 ②）：转成一条 `AgentActivityEvent` 交给主控面板，
   * 与深章阶段产出/共识轨迹同一条 activities 通道展示与落快照。
   */
  readonly onActivityEvent?: (event: AgentActivityEvent) => void
  /** 门控拦截时一键直达「主控 → AI 实况」重跑门控；缺省不渲染按钮。 */
  readonly onOpenGateRerun?: () => void
  /** 记忆提取模型未配置时跳转到「设置 → 小说」；缺省不渲染按钮（平滑降级）。 */
  readonly onOpenExtractSettings?: () => void
  /** 记忆提取模型未配置时打开手动快照回填面板；缺省不渲染按钮（平滑降级）。 */
  readonly onOpenSnapshotIngest?: () => void
  /** 采纳落盘完成后通知外层同步当前选中章节与目录树。 */
  readonly onAdopted?: (formalChapterPath: string) => void | Promise<void>
}

const INITIAL_DIALOG_STATE = {
  open: false,
  mode: "preview" as "preview" | "diff",
  draft: null as ChapterDraft | null,
  targetPath: null as string | null,
  existingContent: null as string | null,
  loading: false,
  error: null as string | null,
}

interface MainControlDraftRowProps {
  readonly draft: ChapterDraft
  readonly discardingId: string | null
  readonly onOpenPreview: (draft: ChapterDraft) => void
  readonly onEditDraft: (draft: ChapterDraft) => void
  readonly onDiscardDraft: (draft: ChapterDraft) => void
  readonly onOpenGateRerun?: () => void
  readonly onAskAdopt: (draft: ChapterDraft) => void
}

function MainControlDraftRow({
  draft,
  discardingId,
  onOpenPreview,
  onEditDraft,
  onDiscardDraft,
  onOpenGateRerun,
  onAskAdopt,
}: MainControlDraftRowProps) {
  const { t } = useTranslation()
  const gateStatus = getDraftGateStatus(draft)
  const wordCount = draft.content.replace(/\s/g, "").length
  const createdLabel = formatDraftCreatedAt(draft.createdAt)
  return (
    <li
      className="flex flex-col gap-1 rounded border border-border/60 p-1.5 text-xs"
      data-testid={`main-control-draft-row-${draft.id}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-primary">{draft.chapterName}</span>
        <code className="truncate text-xs text-muted-foreground">{draft.id}</code>
        <span
          data-testid={`main-control-draft-gate-badge-${draft.id}`}
          data-gate-status={gateStatus}
          className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${GATE_BADGE_CLASSES[gateStatus]}`}
        >
          {t(GATE_BADGE_KEYS[gateStatus])}
        </span>
        <span className="text-muted-foreground" data-testid={`main-control-draft-words-${draft.id}`}>
          {t("mainControl.draftWords", { count: wordCount })}
        </span>
        {createdLabel ? (
          <span className="text-muted-foreground" data-testid={`main-control-draft-time-${draft.id}`}>
            {createdLabel}
          </span>
        ) : null}
      </div>
      {draft.partial ? (
        <p
          className="rounded border border-warning/40 bg-warning/10 px-1.5 py-1 text-warning-foreground"
          data-testid={`main-control-draft-partial-${draft.id}`}
        >
          {t("mainControl.draftPartialHint")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className="h-7 rounded-md border border-border px-2 text-xs hover:bg-accent"
          data-testid={`main-control-draft-preview-${draft.id}`}
          onClick={() => onOpenPreview(draft)}
        >
          {t("mainControl.draftPreview")}
        </button>
        {draft.status === "saved" ? (
          <span className="ml-auto flex items-center gap-1 text-success" data-testid={`main-control-draft-saved-${draft.id}`}>
            <CheckCircle2 className="h-3 w-3" />
            {t("mainControl.draftSavedAlready")}
          </span>
        ) : gateStatus === "partial" ? (
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="h-7 shrink-0 rounded-md border border-primary/60 px-2 text-xs text-primary hover:bg-accent"
              data-testid={`main-control-draft-edit-${draft.id}`}
              onClick={() => onEditDraft(draft)}
            >
              {t("mainControl.draftEditInEditor")}
            </button>
            <button
              type="button"
              disabled={discardingId !== null}
              className="h-7 shrink-0 rounded-md border border-destructive/50 px-2 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-40"
              data-testid={`main-control-draft-discard-${draft.id}`}
              onClick={() => onDiscardDraft(draft)}
            >
              {t("mainControl.draftDiscard")}
            </button>
          </div>
        ) : draftNeedsGateReview(draft) ? (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground" data-testid={`main-control-draft-gate-${draft.id}`}>
              {t("mainControl.draftGateRequired")}
            </span>
            {onOpenGateRerun ? (
              <button
                type="button"
                className="h-7 shrink-0 rounded-md border border-primary/60 px-2 text-xs text-primary hover:bg-accent"
                data-testid={`main-control-draft-gate-go-${draft.id}`}
                onClick={onOpenGateRerun}
              >
                {t("mainControl.draftGateGoRerun")}
              </button>
            ) : null}
          </div>
        ) : (
          <button
            type="button"
            className="ml-auto h-7 rounded-md border px-2 text-xs"
            data-testid={`main-control-draft-adopt-${draft.id}`}
            onClick={() => onAskAdopt(draft)}
          >
            {t("mainControl.draftAccept")}
          </button>
        )}
      </div>
    </li>
  )
}

function MainControlAdoptConfirmPanel({
  pending,
  busy,
  runContinuationTraining,
  onChangeTraining,
  onConfirm,
  onOpenDiff,
  onCancel,
}: {
  pending: PendingAdopt
  busy: boolean
  runContinuationTraining: boolean
  onChangeTraining: (next: boolean) => void
  onConfirm: () => void
  onOpenDiff: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      className="mt-1 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs"
      data-testid="main-control-draft-adopt-confirm"
    >
      <p className="font-medium">{t("mainControl.draftAcceptTitle")}</p>
      <p className="text-muted-foreground">{t("mainControl.draftAcceptPath", { path: pending.target })}</p>
      <p className="text-muted-foreground">
        {pending.occupied ? t("mainControl.draftAcceptOccupied") : t("mainControl.draftAcceptHint")}
      </p>
      <DraftContinuationTrainingToggle checked={runContinuationTraining} disabled={busy} onChange={onChangeTraining} />
      <div className="mt-1 flex flex-wrap items-center gap-1">
        <button
          type="button"
          className="h-7 rounded-md border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground disabled:opacity-40"
          data-testid="main-control-draft-adopt-confirm-accept"
          disabled={busy || draftNeedsGateReview(pending.draft)}
          onClick={onConfirm}
        >
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          {t("mainControl.draftAcceptConfirm")}
        </button>
        <button
          type="button"
          className="h-7 rounded-md border border-border px-2 text-xs hover:bg-accent"
          data-testid="main-control-draft-adopt-confirm-diff"
          onClick={onOpenDiff}
        >
          {t("mainControl.draftCompareDiff")}
        </button>
        <button
          type="button"
          className="h-7 rounded-md border px-2 text-xs"
          data-testid="main-control-draft-adopt-confirm-cancel"
          onClick={onCancel}
        >
          {t("mainControl.draftAcceptCancel")}
        </button>
      </div>
    </div>
  )
}

function useMainControlDraftAdoptController(props: MainControlDraftAdoptBlockProps) {
  const { projectPath, selectedFile = null, onActivityEvent, onAdopted } = props
  const { t } = useTranslation()
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [drafts, setDrafts] = useState<ChapterDraft[]>([])
  const [pending, setPending] = useState<PendingAdopt | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [noteIsError, setNoteIsError] = useState(false)
  const [lastIngestStatus, setLastIngestStatus] = useState<AcceptDraftIngestStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [discardingId, setDiscardingId] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [runContinuationTraining, setRunContinuationTraining] = useState(false)
  const [dialogState, setDialogState] = useState(INITIAL_DIALOG_STATE)

  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const adoptGuardRef = useRef(createDraftDialogGuard())
  const confirmAdoptGuardRef = useRef(createDraftDialogGuard())
  const discardGuardRef = useRef(createDraftDialogGuard())
  const diffGuardRef = useRef(createDraftDialogGuard())
  const adoptionOwnerRef = useRef<object>({})
  const adoptionCoordinator = getChapterWriteCoordinator()
  const recoveredProjectRef = useRef<string | null>(null)
  const pendingRef = useRef<PendingAdopt | null>(null)
  pendingRef.current = pending
  const busyRef = useRef(false)
  busyRef.current = busy

  useEffect(() => {
    mountedRef.current = true
    const guards = [adoptGuardRef.current, confirmAdoptGuardRef.current, discardGuardRef.current, diffGuardRef.current]
    return () => {
      mountedRef.current = false
      for (const g of guards) g.invalidate()
    }
  }, [])

  useEffect(() => {
    const owner = adoptionOwnerRef.current
    return () => {
      adoptionCoordinator.releaseOwnedAdoptions(owner)
    }
  }, [adoptionCoordinator])

  useEffect(() => {
    adoptGuardRef.current.invalidate()
    confirmAdoptGuardRef.current.invalidate()
    discardGuardRef.current.invalidate()
    diffGuardRef.current.invalidate()
    setPending(null)
    setNote(null)
    setNoteIsError(false)
    setLastIngestStatus(null)
    setBusy(false)
    setDiscardingId(null)
    setRunContinuationTraining(false)
    setDialogState((prev) => (prev.open || prev.loading ? { ...prev, open: false, loading: false } : prev))
  }, [projectPath])

  useEffect(() => {
    if (!projectPath) return
    const activeProjectPath = projectPath
    let cancelled = false
    void listChapterDrafts(activeProjectPath)
      .then(async (rows) => {
        let effectiveRows = rows
        const canRunStartupRecovery =
          recoveredProjectRef.current !== activeProjectPath
          && !pendingRef.current
          && !busyRef.current
        if (canRunStartupRecovery) {
          recoveredProjectRef.current = activeProjectPath
          if (rows.some((row) => row.status === "confirming" || row.status === "saving")) {
            try {
              await recoverInterruptedDrafts(activeProjectPath)
              effectiveRows = await listChapterDrafts(activeProjectPath)
            } catch (recoverErr) {
              logger.warn("main-control-draft-adopt-block", "recoverInterruptedDrafts failed, keeping listed drafts", {
                projectPath: activeProjectPath,
                error: toErrorMessage(recoverErr),
              })
            }
          }
        }
        if (!cancelled && mountedRef.current && projectPathRef.current === activeProjectPath) {
          setDrafts(effectiveRows.filter((row) => row.status !== "failed"))
        }
      })
      .catch((error) => {
        if (!cancelled && mountedRef.current && projectPathRef.current === activeProjectPath) {
          setNoteIsError(true)
          setNote(toErrorMessage(error))
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, reloadKey, dataVersion])

  return {
    t, llmConfig, novelConfig, bumpDataVersion, setSelectedFile, setActiveView,
    drafts, pending, setPending, note, setNote, noteIsError, setNoteIsError,
    lastIngestStatus, setLastIngestStatus, busy, setBusy, discardingId, setDiscardingId,
    reloadKey, setReloadKey, runContinuationTraining, setRunContinuationTraining,
    dialogState, setDialogState, mountedRef, projectPathRef, adoptGuardRef,
    confirmAdoptGuardRef, discardGuardRef, diffGuardRef, adoptionOwnerRef,
    adoptionCoordinator, selectedFile, onActivityEvent, onAdopted,
  }
}

async function runConfirmAdoptAction(
  ctx: ReturnType<typeof useMainControlDraftAdoptController>,
): Promise<void> {
  const { pending, projectPathRef, confirmAdoptGuardRef, mountedRef, adoptionCoordinator, adoptionOwnerRef } = ctx
  const adoptPending = pending!
  if (draftNeedsGateReview(adoptPending.draft)) return
  const adoptProjectPath = projectPathRef.current
  const token = confirmAdoptGuardRef.current.begin()
  const isStale = () =>
    !mountedRef.current || !confirmAdoptGuardRef.current.isCurrent(token) || projectPathRef.current !== adoptProjectPath
  const begin = adoptionCoordinator.beginAdoption(adoptPending.target, adoptionOwnerRef.current)
  if (!begin.ok) {
    ctx.setNoteIsError(true)
    ctx.setNote(ctx.t("mainControl.draftAcceptFailed", { message: ctx.t("mainControl.draftAdoptBusy") }))
    ctx.setLastIngestStatus(null)
    return
  }
  const lease = begin.lease
  ctx.setBusy(true)
  try {
    await begin.admittedTail
    if (isStale()) return
    const runAdopt = () =>
      adoptMainControlDraft({
        projectPath: adoptProjectPath,
        draftId: adoptPending.draft.id,
        chapterName: adoptPending.draft.chapterName,
        confirmed: true,
        novelConfig: ctx.novelConfig,
        llmConfig: ctx.llmConfig,
        formalChapterPath: adoptPending.target,
        expectedDraftContent: adoptPending.draft.content,
        ...(ctx.runContinuationTraining ? { continuationTraining: { enabled: true } } : {}),
      })
    const outcome = await (lease ? adoptionCoordinator.runAdoption(lease, runAdopt) : runAdopt())
    if (isStale()) return
    const formalChapterPath = normalizePath(outcome.formalChapterPath || adoptPending.target)
    ctx.setPending(null)
    ctx.setRunContinuationTraining(false)
    ctx.setNoteIsError(false)
    ctx.setNote(formatDraftAdoptNote(ctx.t, outcome, formalChapterPath))
    ctx.setLastIngestStatus(outcome.ingest)
    ctx.onActivityEvent?.(buildIngestActivity(outcome))
    ctx.setReloadKey((key) => key + 1)
    ctx.bumpDataVersion?.()
    try {
      await ctx.onAdopted?.(formalChapterPath)
    } catch {
      // 正文与记忆结果已落盘；父层同步刷新失败不应覆盖成采纳失败。
    }
  } catch (error) {
    if (isStale()) return
    cancelDraftConfirmNonFatal(adoptProjectPath, adoptPending.draft.id, "cancelDraftConfirmation after adopt failure")
    ctx.setNoteIsError(true)
    ctx.setNote(ctx.t("mainControl.draftAcceptFailed", { message: toErrorMessage(error) }))
    ctx.setLastIngestStatus(null)
  } finally {
    if (lease) adoptionCoordinator.releaseAdoption(lease)
    if (!isStale()) ctx.setBusy(false)
  }
}

function cancelDraftConfirmNonFatal(projectPath: string, draftId: string, context: string): void {
  void cancelDraftConfirmation(projectPath, draftId).catch((err) => {
    logger.warn("MainControlDraftAdoptBlock", `${context} failed (non-fatal)`, {
      draftId,
      error: toErrorMessage(err),
    })
  })
}

async function runAskAdoptAction(
  projectPath: string,
  draft: ChapterDraft,
  ctx: ReturnType<typeof useMainControlDraftAdoptController>,
): Promise<void> {
  if (!projectPath) return
  ctx.setRunContinuationTraining(false)
  const token = ctx.adoptGuardRef.current.begin()
  ctx.diffGuardRef.current.invalidate()
  ctx.setLastIngestStatus(null)
  const isStale = () => !ctx.mountedRef.current || !ctx.adoptGuardRef.current.isCurrent(token)
  let target = ""
  try {
    target = await resolveChapterDraftAdoptionTarget(projectPath, draft, ctx.selectedFile)
  } catch (error) {
    if (isStale()) return
    ctx.setNoteIsError(true)
    ctx.setNote(ctx.t("mainControl.draftAcceptFailed", { message: toErrorMessage(error) }))
    ctx.setLastIngestStatus(null)
    return
  }
  if (isStale()) return
  const occupied = await fileExists(target).catch((err) => { void err; return true })
  if (isStale()) return
  const prevPendingId = ctx.pending?.draft.id
  if (prevPendingId && prevPendingId !== draft.id) {
    try {
      await cancelDraftConfirmation(projectPath, prevPendingId)
    } catch (err) {
      logger.warn("MainControlDraftAdoptBlock", "cancelDraftConfirmation for previous draft failed (non-fatal)", {
        draftId: prevPendingId,
        error: toErrorMessage(err),
      })
    }
    if (isStale()) return
    ctx.setPending(null)
  }
  try {
    await beginDraftConfirmation(projectPath, draft.id, undefined, target)
  } catch (error) {
    if (isStale()) return
    ctx.setPending(null)
    logger.warn("MainControlDraftAdoptBlock", "beginDraftConfirmation failed (fail-closed)", {
      draftId: draft.id,
      error: toErrorMessage(error),
    })
    ctx.setNoteIsError(true)
    ctx.setNote(ctx.t("mainControl.draftAcceptFailed", { message: toErrorMessage(error) }))
    ctx.setLastIngestStatus(null)
    return
  }
  if (isStale()) return
  ctx.setPending({ draft, target, occupied })
  ctx.setNote(null)
  ctx.setNoteIsError(false)
  ctx.setLastIngestStatus(null)
}

export function MainControlDraftAdoptBlock(props: MainControlDraftAdoptBlockProps) {
  const { projectPath, onOpenGateRerun, onOpenExtractSettings, onOpenSnapshotIngest } = props
  const ctx = useMainControlDraftAdoptController(props)
  const { t, drafts, pending, note, noteIsError, lastIngestStatus, busy, discardingId, reloadKey, runContinuationTraining, dialogState } = ctx

  function openPreview(draft: ChapterDraft): void {
    ctx.diffGuardRef.current.invalidate()
    ctx.setDialogState({ open: true, mode: "preview", draft, targetPath: null, existingContent: null, loading: false, error: null })
  }

  async function openOverwriteDiff(targetPending: PendingAdopt): Promise<void> {
    const token = ctx.diffGuardRef.current.begin()
    ctx.setDialogState({
      open: true, mode: "diff", draft: targetPending.draft, targetPath: targetPending.target,
      existingContent: null, loading: targetPending.occupied, error: null,
    })
    if (!targetPending.occupied) return
    try {
      const existing = await readFile(targetPending.target)
      if (!ctx.mountedRef.current || !ctx.diffGuardRef.current.isCurrent(token)) return
      ctx.setDialogState((prev) => ({ ...prev, existingContent: existing, loading: false }))
    } catch (err) {
      if (!ctx.mountedRef.current || !ctx.diffGuardRef.current.isCurrent(token)) return
      ctx.setDialogState((prev) => ({ ...prev, loading: false, error: t("mainControl.draftDiffLoadFailed", { message: toErrorMessage(err) }) }))
    }
  }

  function handleEditDraftInEditor(draft: ChapterDraft): void {
    if (!projectPath) return
    ctx.setSelectedFile?.(`${normalizePath(projectPath).replace(/\/+$/, "")}/${DRAFTS_DIR}/${draft.id}.md`)
    ctx.setActiveView?.("wiki")
  }

  async function handleDiscardDraft(draft: ChapterDraft): Promise<void> {
    if (!projectPath || discardingId) return
    const discardProjectPath = ctx.projectPathRef.current
    const token = ctx.discardGuardRef.current.begin()
    const isStale = () => !ctx.mountedRef.current || !ctx.discardGuardRef.current.isCurrent(token) || ctx.projectPathRef.current !== discardProjectPath
    ctx.setDiscardingId(draft.id)
    try {
      await discardChapterDraft(discardProjectPath, draft.id)
      if (isStale()) return
      if (pending?.draft.id === draft.id) ctx.setPending(null)
      ctx.setNoteIsError(false)
      ctx.setNote(t("mainControl.draftDiscarded", { name: draft.chapterName }))
      ctx.setLastIngestStatus(null)
      ctx.setReloadKey((key) => key + 1)
      ctx.bumpDataVersion?.()
    } catch (error) {
      if (isStale()) return
      ctx.setNoteIsError(true)
      ctx.setNote(t("mainControl.draftDiscardFailed", { message: toErrorMessage(error) }))
      ctx.setLastIngestStatus(null)
    } finally {
      if (!isStale()) ctx.setDiscardingId(null)
    }
  }

  return (
    <div className="rounded-lg border p-2" data-testid="main-control-draft-adopt">
      {drafts.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="main-control-draft-adopt-empty">{t("mainControl.draftAdoptEmpty")}</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {drafts.map((draft) => (
            <MainControlDraftRow
              key={draft.id} draft={draft} discardingId={discardingId}
              onOpenPreview={openPreview} onEditDraft={handleEditDraftInEditor}
              onDiscardDraft={(d) => void handleDiscardDraft(d)} onOpenGateRerun={onOpenGateRerun}
              onAskAdopt={(d) => void runAskAdoptAction(projectPath, d, ctx)}
            />
          ))}
        </ul>
      )}
      {pending ? (
        <MainControlAdoptConfirmPanel
          pending={pending} busy={busy} runContinuationTraining={runContinuationTraining}
          onChangeTraining={ctx.setRunContinuationTraining}
          onConfirm={() => void runConfirmAdoptAction(ctx)}
          onOpenDiff={() => void openOverwriteDiff(pending)}
          onCancel={() => {
            if (projectPath) cancelDraftConfirmNonFatal(projectPath, pending.draft.id, "cancelDraftConfirmation")
            ctx.adoptGuardRef.current.invalidate()
            ctx.diffGuardRef.current.invalidate()
            ctx.setPending(null)
            ctx.setRunContinuationTraining(false)
          }}
        />
      ) : null}
      {note ? (
        <p className={`mt-1 flex items-center gap-1 text-xs ${noteIsError ? "text-destructive" : "text-muted-foreground"}`} data-testid="main-control-draft-adopt-note" role={noteIsError ? "alert" : "status"} aria-live={noteIsError ? "assertive" : "polite"}>
          <CircleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
          {note}
        </p>
      ) : null}
      <ChapterDraftIngestGuidance ingestStatus={lastIngestStatus} onOpenExtractSettings={onOpenExtractSettings} onOpenSnapshotIngest={onOpenSnapshotIngest} />
      <MainControlTrainingRulesPanel projectPath={projectPath} reloadKey={reloadKey} onReviewed={() => { ctx.setReloadKey((k) => k + 1); ctx.bumpDataVersion?.() }} />
      <DraftPreviewDiffDialog
        open={dialogState.open}
        onOpenChange={(open) => { if (!open) ctx.diffGuardRef.current.invalidate(); ctx.setDialogState((prev) => ({ ...prev, open, loading: open ? prev.loading : false })) }}
        mode={dialogState.mode} draft={dialogState.draft} targetPath={dialogState.targetPath}
        existingContent={dialogState.existingContent} loading={dialogState.loading} error={dialogState.error}
        onSaveMergedDraft={projectPath ? (source, merged) => saveMergedHunkDraftRevision(projectPath, source, merged, () => { ctx.setReloadKey((k) => k + 1); ctx.bumpDataVersion?.() }) : undefined}
      />
    </div>
  )
}
