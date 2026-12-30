import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { CheckCircle2, CircleAlert, CircleX, type LucideIcon } from "lucide-react"
import { fileExists, readFile } from "@/commands/fs"
import { acceptChapterDraft, acceptChapterDraftWithLifecycle, beginDraftConfirmation, cancelDraftConfirmation, discardChapterDraft, draftNeedsGateReview, getDraftGateStatus, recoverInterruptedDrafts, resolveChapterDraftAdoptionTarget, listChapterDrafts, readDraftChapterNumber, type ApplyReplanDraftToOutlineInput, type ApplyReplanDraftToOutlineResult, type ManualDraftStage6PolishParams, type ManualDraftStage6PolishResult, type PendingReplanProposalView } from "@/lib/novel/chapter"
import { DRAFTS_DIR } from "@/lib/novel/control-plane"
import type { ChapterDraft, DraftGateStatus, MainControlStep } from "@/lib/novel/control-plane"
import type { AcceptDraftAndIngestResult, AcceptDraftIngestStatus } from "@/lib/novel/pipeline"
import { formatDraftAdoptNote } from "@/lib/novel/pipeline"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { ChapterDraftIngestGuidance } from "@/components/novel/chapter-draft-ingest-guidance"
import { DraftPreviewDiffDialog } from "@/components/novel/draft-preview-diff-dialog"
import { createDraftDialogGuard } from "@/components/novel/draft-dialog-guard"
import { DraftStage6PolishButton } from "@/components/novel/draft-stage6-polish-button"
import { PostAcceptReplanCard } from "@/components/novel/post-accept-replan-card"
import { StagedSnapshotsPanel } from "@/components/novel/staged-snapshots-panel"
import { ChapterDraftPendingApproval } from "./chapter-draft-pending-approval"
import { DraftDockFuseExtendButton, DraftDockHeaderArchiveButton } from "./chapter-draft-dock-fuse-actions"
import { ChapterDraftDockBatchAccept } from "./chapter-draft-dock-batch-accept"
import { ChapterDraftDockMemoryGapWarning, useDraftDockMemoryGapProbe } from "./chapter-draft-dock-memory-gap"
import type { FormalMemoryGapWarning } from "@/lib/novel/control-plane"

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
  return date.toLocaleString(undefined, { hour12: false })
}

/**
 * 呈现语气：只决定视觉，不是第五种 ingest 状态（四态枚举不变）。
 * `settled` 只表示「正文已落盘」；回填四态决定语气 —— 只有 ok 才是「成功」，
 * skipped-* 走警示语气、failed 走错误语气，避免把降级/失败渲染成同一个绿色成功块。
 */
type NoteTone = "success" | "warning" | "error"

/** 四态 → 语气：ok 成功 / 两种 skipped 警示 / failed 错误。 */
const INGEST_NOTE_TONES: Record<AcceptDraftIngestStatus, NoteTone> = {
  ok: "success",
  "skipped-config": "warning",
  "skipped-no-model": "warning",
  "skipped-not-final": "warning",
  pending: "warning",
  partial: "warning",
  failed: "error",
}

/** 语气 → 区块样式：只有 ok 挂 draft-celebrate 庆祝动画，降级/失败不庆祝。 */
const NOTE_TONE_CLASS: Record<NoteTone, string> = {
  success: "draft-celebrate border-success/40 bg-success/10 text-success-foreground",
  warning: "border-warning/40 bg-warning/10 text-warning-foreground",
  error: "border-destructive/40 bg-destructive/10 text-destructive",
}

/** 语气 → 图标：成功用勾，降级/失败不再用 CheckCircle2。 */
const NOTE_TONE_ICONS: Record<NoteTone, LucideIcon> = {
  success: CheckCircle2,
  warning: CircleAlert,
  error: CircleX,
}

/**
 * 采纳即回填的注入点（G2）：writing-workspace 用 acceptDraftAndIngest + 主控 accept seam 装配。
 * 顺序/降级分类归 accept-draft-with-ingest.ts，本组件只呈现四态。
 */
export interface ChapterDraftDockAdoptAndIngestInput {
  projectPath: string
  draftId: string
  formalChapterPath: string
  /** 草稿章节名（用于 status.json external_drafts 同步与持久化熔断键计算）。 */
  chapterName?: string
  /** 目标章号（透传给 acceptDraftAndIngest 触发 finalizeAcceptedChapter 与章节绑定）。 */
  chapterNumber?: number
  /** accept 已落盘的回执：此后即便 ingest 抛错也不能再当「采纳失败」（不掩盖已写正文）。 */
  onAcceptSettled?: () => void
  /** A01 绑定草稿复核期正文快照：不一致则 accept 通道拒绝写入。 */
  expectedDraftContent?: string
}

export type ChapterDraftDockAdoptAndIngest = (
  input: ChapterDraftDockAdoptAndIngestInput,
) => Promise<AcceptDraftAndIngestResult>

export interface ChapterDraftDockProps {
  readonly projectPath: string
  readonly selectedFile: string | null
  readonly onAdopted?: (formalChapterPath: string) => void
  readonly listDrafts?: typeof listChapterDrafts
  readonly acceptDraft?: typeof acceptChapterDraft
  readonly discardDraft?: typeof discardChapterDraft
  readonly readTargetFile?: (path: string) => Promise<string>
  /**
   * 采纳 + 按设置回填记忆的注入点；缺省时不注入 → 仍走上面的 acceptDraft（只采纳），行为不变。
   */
  readonly adoptAndIngest?: ChapterDraftDockAdoptAndIngest
  readonly pathExists?: (path: string) => Promise<boolean>
  /**
   * Q14-B：连续性告警计数（与 toolsBar / Dock 呼吸灯同源 foreshadowOverdue）。
   * null/undefined 或两项均 0 时不渲染告警条（fail-open，不伪造告警）。
   */
  readonly alerts?: { critical: number; warning: number } | null
  /** 空态「去主控生成」：只跳转并预填目标，不直接调模型。缺省不渲染按钮。 */
  readonly onGenerateDraft?: () => void
  /** 采纳成功后「查看记忆更新」：跳到记忆中心。缺省不渲染链接。 */
  readonly onOpenMemory?: () => void
  /** 门控拦截时一键直达「主控 → AI 实况」重跑门控；缺省不渲染按钮。 */
  readonly onOpenGateRerun?: () => void
  /** 记忆提取模型未配置时跳转到「设置 → 小说」；缺省不渲染按钮（平滑降级）。 */
  readonly onOpenExtractSettings?: () => void
  /** 记忆提取模型未配置时打开手动快照回填面板；缺省不渲染按钮（平滑降级）。 */
  readonly onOpenSnapshotIngest?: () => void
  /** S3-PR2：右 Dock 原地生成草稿，无需跳转即可写入 .qm-drafts 并刷新草稿列表。 */
  readonly onRunInlineGenerate?: (goal: string) => Promise<{ ok: boolean; message: string }>
  /** S3-PR2：右 Dock 原地运行三门门控复核（Consistency > Anti-AI > Quality），通过即解锁采纳。 */
  readonly onRunInlineGateReview?: (draft: ChapterDraft) => Promise<{
    passed: boolean
    status: DraftGateStatus
    summary: string
  }>
  /** W3-05：MainControl 返回的待人工确认写入步骤（Stage 2 规划 / 草稿写入）。 */
  readonly pendingApprovals?: readonly MainControlStep[]
  /** W3-05：当前正在审批或拒绝的 callId。 */
  readonly busyApprovalCallId?: string | null
  /** W3-05：显式确认写入回调，点击前不会静默落盘。 */
  readonly onApprovePendingWrite?: (step: MainControlStep) => Promise<{ ok: boolean; message?: string } | void> | void
  /** W3-05：显式拒绝写入回调。 */
  readonly onRejectPendingWrite?: (step: MainControlStep) => Promise<{ ok: boolean; message?: string } | void> | void
  /** 外部容器（如 ACP 抽屉）已独立挂载 StagedSnapshotsPanel 时隐藏内部重复面板。 */
  readonly hideStagedSnapshots?: boolean
  /** Wave D：可选外部注入正式记忆断层预警（缺省由组件按需探测）。 */
  readonly memoryGapWarning?: FormalMemoryGapWarning | null
  /** #196.2：可选覆盖 Stage 6 局部精修执行器（仅写回草稿，不绕过 Draft-first）。 */
  readonly onRunStage6Polish?: (params: ManualDraftStage6PolishParams) => Promise<ManualDraftStage6PolishResult>
  /** #196.3：可选注入待确认 replanDraft 条目与人工确认写回大纲处理器。 */
  readonly pendingReplanEntries?: readonly PendingReplanProposalView[]
  readonly onApplyReplan?: (input: ApplyReplanDraftToOutlineInput) => Promise<ApplyReplanDraftToOutlineResult>
}

interface PendingAdopt {
  draft: ChapterDraft
  target: string
  occupied: boolean
}

type DraftDockTranslate = ReturnType<typeof useTranslation>["t"]

interface DraftDialogState {
  open: boolean
  mode: "preview" | "diff"
  draft: ChapterDraft | null
  targetPath: string | null
  existingContent: string | null
  loading: boolean
  error: string | null
}

const INITIAL_DIALOG_STATE: DraftDialogState = {
  open: false,
  mode: "preview",
  draft: null,
  targetPath: null,
  existingContent: null,
  loading: false,
  error: null,
}

function useChapterDraftDockState(
  projectPath: string,
  listDrafts: typeof listChapterDrafts,
  dataVersion: number,
  t: DraftDockTranslate,
) {
  const [drafts, setDrafts] = useState<ChapterDraft[]>([])
  const [pending, setPending] = useState<PendingAdopt | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // 成功态由显式 state 驱动（不比对文案）：只说「已落盘」，语气由回填四态决定。
  const [settled, setSettled] = useState(false)
  const [noteTone, setNoteTone] = useState<NoteTone>("success")
  const [lastIngestStatus, setLastIngestStatus] = useState<AcceptDraftIngestStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [discardingId, setDiscardingId] = useState<string | null>(null)
  const [inlineGoal, setInlineGoal] = useState("")
  const [generating, setGenerating] = useState(false)
  const [gatingId, setGatingId] = useState<string | null>(null)
  const [localBusyApprovalId, setLocalBusyApprovalId] = useState<string | null>(null)
  const [inlineFeedback, setInlineFeedback] = useState<{ tone: NoteTone; text: string } | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [dialogState, setDialogState] = useState<DraftDialogState>(INITIAL_DIALOG_STATE)

  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const recoveredProjectRef = useRef<string | null>(null)
  const pendingRef = useRef<PendingAdopt | null>(null)
  pendingRef.current = pending
  const busyRef = useRef(false)
  busyRef.current = busy
  const guards = useRef({
    adopt: createDraftDialogGuard(),
    confirmAdopt: createDraftDialogGuard(),
    discard: createDraftDialogGuard(),
    diff: createDraftDialogGuard(),
    inlineGenerate: createDraftDialogGuard(),
    inlineGate: createDraftDialogGuard(),
    pendingApproval: createDraftDialogGuard(),
  })

  useEffect(() => {
    mountedRef.current = true
    const g = guards.current
    return () => {
      mountedRef.current = false
      Object.values(g).forEach((guard) => guard.invalidate())
    }
  }, [])

  useEffect(() => {
    Object.values(guards.current).forEach((guard) => guard.invalidate())
    setPending(null); setNote(null); setSettled(false); setNoteTone("success")
    setLastIngestStatus(null); setBusy(false); setDiscardingId(null); setGenerating(false)
    setGatingId(null); setLocalBusyApprovalId(null); setInlineFeedback(null); setInlineGoal("")
    setDialogState((prev) => (prev.open || prev.loading ? { ...prev, open: false, loading: false } : prev))
  }, [projectPath])

  useEffect(() => {
    if (!projectPath) return
    const activeProjectPath = projectPath
    let cancelled = false
    void listDrafts(activeProjectPath)
      .then(async (rows) => {
        let effectiveRows = rows
        const canRunStartupRecovery =
          listDrafts === listChapterDrafts
          && recoveredProjectRef.current !== activeProjectPath
          && !pendingRef.current
          && !busyRef.current
        if (canRunStartupRecovery) {
          recoveredProjectRef.current = activeProjectPath
          if (rows.some((row) => row.status === "confirming" || row.status === "saving")) {
            try {
              await recoverInterruptedDrafts(activeProjectPath)
              effectiveRows = await listDrafts(activeProjectPath)
            } catch (err) {
              logger.warn("chapter-draft-dock", "recoverInterruptedDrafts failed, keeping listed drafts", {
                projectPath: activeProjectPath,
                error: toErrorMessage(err),
              })
            }
          }
        }
        // BLOCKING-3：默认隐藏已丢弃（status === "failed"）草稿
        if (!cancelled && mountedRef.current && projectPathRef.current === activeProjectPath) {
          setDrafts(effectiveRows.filter((row) => row.status !== "failed"))
        }
      })
      .catch((err) => {
        void err
        if (!cancelled && mountedRef.current && projectPathRef.current === activeProjectPath) {
          setNote(t("workspace.draftDock.loadFailed"))
        }
      })
    return () => { cancelled = true }
  }, [listDrafts, projectPath, reloadKey, dataVersion, t])

  return {
    drafts, pending, setPending, note, setNote, settled, setSettled, noteTone, setNoteTone,
    lastIngestStatus, setLastIngestStatus, busy, setBusy, discardingId, setDiscardingId,
    inlineGoal, setInlineGoal, generating, setGenerating, gatingId, setGatingId,
    localBusyApprovalId, setLocalBusyApprovalId, inlineFeedback, setInlineFeedback,
    setReloadKey, dialogState, setDialogState, mountedRef, projectPathRef, guards,
  }
}

type DockStateBundle = ReturnType<typeof useChapterDraftDockState>

async function executeDraftConfirmAdopt(params: {
  state: DockStateBundle
  t: DraftDockTranslate
  adoptAndIngest?: ChapterDraftDockAdoptAndIngest
  acceptDraft: typeof acceptChapterDraft
  bumpDataVersion?: () => void
  onAdopted?: (formalChapterPath: string) => void
}): Promise<void> {
  const { state, t, adoptAndIngest, acceptDraft, bumpDataVersion, onAdopted } = params
  const adoptPending = state.pending!
  if (draftNeedsGateReview(adoptPending.draft)) return
  const adoptProjectPath = state.projectPathRef.current
  const token = state.guards.current.confirmAdopt.begin()
  const isStale = () =>
    !state.mountedRef.current ||
    !state.guards.current.confirmAdopt.isCurrent(token) ||
    state.projectPathRef.current !== adoptProjectPath
  state.setBusy(true)
  // 局部回执（不用 ref、不靠 await 后读过期闭包）：区分「采纳没落盘」与「已落盘但回填异常」。
  let acceptSettled = false
  try {
    if (adoptAndIngest) {
      const chapterNumber = readDraftChapterNumber(adoptPending.draft.chapterName)
      const outcome = await adoptAndIngest({
        projectPath: adoptProjectPath,
        draftId: adoptPending.draft.id,
        formalChapterPath: adoptPending.target,
        chapterName: adoptPending.draft.chapterName,
        ...(chapterNumber !== undefined ? { chapterNumber } : {}),
        expectedDraftContent: adoptPending.draft.content,
        onAcceptSettled: () => { acceptSettled = true },
      })
      if (isStale()) return
      state.setPending(null); state.setSettled(true)
      state.setNoteTone(outcome.failReason === "memory_pending" || outcome.failReason === "not_final" ? "warning" : INGEST_NOTE_TONES[outcome.ingest])
      state.setNote(formatDraftAdoptNote(t, outcome))
      state.setLastIngestStatus(outcome.ingest)
      state.setReloadKey((k) => k + 1); bumpDataVersion?.(); onAdopted?.(outcome.formalChapterPath)
    } else {
      const effectiveAccept = acceptDraft === acceptChapterDraft ? acceptChapterDraftWithLifecycle : acceptDraft
      const result = await effectiveAccept({
        projectPath: adoptProjectPath,
        draftId: adoptPending.draft.id,
        formalChapterPath: adoptPending.target,
        confirmed: true,
        expectedDraftContent: adoptPending.draft.content,
      })
      if (isStale()) return
      state.setPending(null); state.setSettled(true); state.setNoteTone("success")
      state.setNote(t("workspace.draftDock.adoptedFormal"))
      state.setLastIngestStatus(null)
      state.setReloadKey((k) => k + 1); bumpDataVersion?.(); onAdopted?.(result.formalChapterPath)
    }
  } catch (error) {
    if (isStale()) return
    if (acceptSettled) {
      // 正文已落盘、只是回填抛错：如实呈现「已写入 + 回填失败」，不删除/不重写正式章（零回滚）。
      state.setPending(null); state.setSettled(true); state.setNoteTone("error")
      state.setNote(`${t("mainControl.draftAcceptDone", { path: adoptPending.target })} · ${t("mainControl.draftIngestFailed", { reason: toErrorMessage(error) })}`)
      state.setLastIngestStatus(null); state.setReloadKey((k) => k + 1); bumpDataVersion?.(); onAdopted?.(adoptPending.target)
    } else {
      void cancelDraftConfirmation(adoptProjectPath, adoptPending.draft.id).catch((cancelErr) => {
        logger.warn("chapter-draft-dock", "cancelDraftConfirmation after adopt failure failed (non-blocking)", {
          draftId: adoptPending.draft.id,
          error: toErrorMessage(cancelErr),
        })
      })
      state.setSettled(false); state.setNoteTone("error"); state.setLastIngestStatus(null)
      state.setNote(error instanceof Error ? error.message : t("workspace.draftDock.notAdopted"))
    }
  } finally {
    if (!isStale()) state.setBusy(false)
  }
}

async function askAdoptDraftAction(
  draft: ChapterDraft,
  projectPath: string,
  selectedFile: string | null,
  pathExistsFn: (p: string) => Promise<boolean>,
  state: DockStateBundle,
  t: DraftDockTranslate,
  persistLifecycle = false,
): Promise<void> {
  const token = state.guards.current.adopt.begin()
  state.guards.current.diff.invalidate()
  state.setSettled(false); state.setNoteTone("success"); state.setLastIngestStatus(null)
  let target = ""
  try {
    target = await resolveChapterDraftAdoptionTarget(projectPath, draft, selectedFile)
  } catch (error) {
    if (!state.mountedRef.current || !state.guards.current.adopt.isCurrent(token)) return
    state.setNoteTone("error"); state.setLastIngestStatus(null)
    state.setNote(error instanceof Error ? error.message : t("workspace.draftDock.resolveTargetFailed"))
    return
  }
  if (!state.mountedRef.current || !state.guards.current.adopt.isCurrent(token)) return
  const occupied = await pathExistsFn(target).catch((err) => { void err; return true })
  if (!state.mountedRef.current || !state.guards.current.adopt.isCurrent(token)) return
  if (persistLifecycle) {
    const prevPendingId = state.pending?.draft.id
    if (prevPendingId && prevPendingId !== draft.id) {
      await cancelDraftConfirmation(projectPath, prevPendingId).catch((err) => {
        logger.warn("chapter-draft-dock", "cancelDraftConfirmation for previous draft failed (non-blocking)", { draftId: prevPendingId, error: toErrorMessage(err) })
      })
      if (!state.mountedRef.current || !state.guards.current.adopt.isCurrent(token)) return
      state.setPending(null)
    }
    try {
      await beginDraftConfirmation(projectPath, draft.id, undefined, target)
    } catch (err) {
      logger.warn("chapter-draft-dock", "beginDraftConfirmation failed (fail-closed)", { draftId: draft.id, error: toErrorMessage(err) })
      if (!state.mountedRef.current || !state.guards.current.adopt.isCurrent(token)) return
      state.setPending(null)
      state.setNoteTone("error")
      state.setNote(t("workspace.draftDock.confirmPersistFailed"))
      return
    }
    if (!state.mountedRef.current || !state.guards.current.adopt.isCurrent(token)) return
  }
  state.setPending({ draft, target, occupied }); state.setNote(null)
}

async function openDraftOverwriteDiffAction(
  targetPending: PendingAdopt,
  readTargetFile: (path: string) => Promise<string>,
  state: DockStateBundle,
  t: DraftDockTranslate,
): Promise<void> {
  const token = state.guards.current.diff.begin()
  state.setDialogState({
    open: true, mode: "diff", draft: targetPending.draft, targetPath: targetPending.target,
    existingContent: null, loading: targetPending.occupied, error: null,
  })
  if (!targetPending.occupied) return
  try {
    const existing = await readTargetFile(targetPending.target)
    if (!state.mountedRef.current || !state.guards.current.diff.isCurrent(token)) return
    state.setDialogState((prev) => ({ ...prev, existingContent: existing, loading: false }))
  } catch (err) {
    if (!state.mountedRef.current || !state.guards.current.diff.isCurrent(token)) return
    state.setDialogState((prev) => ({ ...prev, loading: false, error: t("mainControl.draftDiffLoadFailed", { message: toErrorMessage(err) }) }))
  }
}

async function discardDraftAction(
  draft: ChapterDraft,
  projectPath: string,
  discardDraft: typeof discardChapterDraft,
  state: DockStateBundle,
  t: DraftDockTranslate,
  bumpDataVersion?: () => void,
): Promise<void> {
  if (!projectPath || state.discardingId) return
  const discardProjectPath = state.projectPathRef.current
  const token = state.guards.current.discard.begin()
  const isStale = () =>
    !state.mountedRef.current ||
    !state.guards.current.discard.isCurrent(token) ||
    state.projectPathRef.current !== discardProjectPath
  state.setDiscardingId(draft.id); state.setSettled(false); state.setLastIngestStatus(null)
  try {
    // BLOCKING-3：必须经 discardChapterDraft 原子标废，严禁调 deleteFile
    await discardDraft(discardProjectPath, draft.id)
    if (isStale()) return
    if (state.pending?.draft.id === draft.id) state.setPending(null)
    state.setNoteTone("warning")
    state.setNote(t("mainControl.draftDiscarded", { name: draft.chapterName }))
    state.setReloadKey((k) => k + 1); bumpDataVersion?.()
  } catch (err) {
    if (isStale()) return
    state.setNoteTone("error")
    state.setNote(t("mainControl.draftDiscardFailed", { message: toErrorMessage(err) }))
  } finally {
    if (!isStale()) state.setDiscardingId(null)
  }
}

function useDraftDockInlineActions(params: {
  state: DockStateBundle
  effectiveBusyApprovalCallId: string | null
  onRunInlineGenerate?: ChapterDraftDockProps["onRunInlineGenerate"]
  onRunInlineGateReview?: ChapterDraftDockProps["onRunInlineGateReview"]
  onApprovePendingWrite?: ChapterDraftDockProps["onApprovePendingWrite"]
  onRejectPendingWrite?: ChapterDraftDockProps["onRejectPendingWrite"]
  bumpDataVersion?: () => void
}) {
  const {
    state, effectiveBusyApprovalCallId, onRunInlineGenerate, onRunInlineGateReview,
    onApprovePendingWrite, onRejectPendingWrite, bumpDataVersion,
  } = params

  async function runInlineGenerate(): Promise<void> {
    if (!onRunInlineGenerate || state.generating) return
    const guard = state.guards.current.inlineGenerate
    const token = guard.begin()
    state.setGenerating(true); state.setInlineFeedback(null)
    try {
      const result = await onRunInlineGenerate(state.inlineGoal.trim())
      if (!guard.isCurrent(token)) return
      state.setInlineFeedback({ tone: result.ok ? "success" : "warning", text: result.message })
      if (result.ok) {
        state.setInlineGoal(""); state.setReloadKey((k) => k + 1); bumpDataVersion?.()
      }
    } catch (err) {
      if (!guard.isCurrent(token)) return
      state.setInlineFeedback({ tone: "error", text: toErrorMessage(err) })
    } finally {
      if (guard.isCurrent(token)) state.setGenerating(false)
    }
  }

  async function runInlineGate(draft: ChapterDraft): Promise<void> {
    if (!onRunInlineGateReview || state.gatingId) return
    const guard = state.guards.current.inlineGate
    const token = guard.begin()
    state.setGatingId(draft.id); state.setInlineFeedback(null)
    try {
      const outcome = await onRunInlineGateReview(draft)
      if (!guard.isCurrent(token)) return
      state.setInlineFeedback({ tone: outcome.passed ? "success" : outcome.status === "blocked" ? "error" : "warning", text: outcome.summary })
      state.setReloadKey((k) => k + 1); bumpDataVersion?.()
    } catch (err) {
      if (!guard.isCurrent(token)) return
      state.setInlineFeedback({ tone: "error", text: toErrorMessage(err) })
    } finally {
      if (guard.isCurrent(token)) state.setGatingId(null)
    }
  }

  async function handleApprovePending(step: MainControlStep): Promise<void> {
    if (!onApprovePendingWrite || effectiveBusyApprovalCallId) return
    const guard = state.guards.current.pendingApproval
    const token = guard.begin()
    state.setLocalBusyApprovalId(step.callId)
    try {
      const outcome = await onApprovePendingWrite(step)
      if (!guard.isCurrent(token)) return
      if (outcome && typeof outcome === "object") {
        if (outcome.message) state.setInlineFeedback({ tone: outcome.ok ? "success" : "warning", text: outcome.message })
        if (outcome.ok) { state.setReloadKey((k) => k + 1); bumpDataVersion?.() }
      }
    } catch (err) {
      if (!guard.isCurrent(token)) return
      state.setInlineFeedback({ tone: "error", text: toErrorMessage(err) })
    } finally {
      if (guard.isCurrent(token)) state.setLocalBusyApprovalId(null)
    }
  }

  async function handleRejectPending(step: MainControlStep): Promise<void> {
    if (!onRejectPendingWrite || effectiveBusyApprovalCallId) return
    const guard = state.guards.current.pendingApproval
    const token = guard.begin()
    state.setLocalBusyApprovalId(step.callId)
    try {
      const outcome = await onRejectPendingWrite(step)
      if (!guard.isCurrent(token)) return
      if (outcome && typeof outcome === "object" && outcome.message) {
        state.setInlineFeedback({ tone: "warning", text: outcome.message })
      }
    } catch (err) {
      if (!guard.isCurrent(token)) return
      state.setInlineFeedback({ tone: "error", text: toErrorMessage(err) })
    } finally {
      if (guard.isCurrent(token)) state.setLocalBusyApprovalId(null)
    }
  }

  return { runInlineGenerate, runInlineGate, handleApprovePending, handleRejectPending }
}

function DraftDockInlineGenerateBox({
  t, inlineGoal, generating, onGoalChange, onGenerate, onOpenWorkspaceGenerate,
}: {
  t: DraftDockTranslate
  inlineGoal: string
  generating: boolean
  onGoalChange: (v: string) => void
  onGenerate: () => void
  onOpenWorkspaceGenerate?: () => void
}) {
  return (
    <div className="space-y-1.5 rounded border border-border/60 bg-muted/20 p-2" data-testid="chapter-draft-inline-generate">
      <input
        type="text"
        value={inlineGoal}
        disabled={generating}
        onChange={(e) => onGoalChange(e.target.value)}
        placeholder={t("workspace.draftDock.inlineGoalPlaceholder")}
        aria-label={t("workspace.draftDock.inlineGoalPlaceholder")}
        data-testid="chapter-draft-inline-goal"
        className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" disabled={generating} onClick={onGenerate} data-testid="chapter-draft-inline-generate-btn" className="rounded bg-primary px-2 py-1 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          {generating ? t("workspace.draftDock.inlineGenerating") : t("workspace.draftDock.inlineGenerateBtn")}
        </button>
        {onOpenWorkspaceGenerate ? (
          <button type="button" className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent" data-testid="chapter-draft-open-workspace-generate" onClick={onOpenWorkspaceGenerate}>
            {t("workspace.draftDock.openWorkspaceGenerate")}
          </button>
        ) : null}
      </div>
    </div>
  )
}

function DraftDockListItem({
  projectPath, draft, discardingId, gatingId, hasInlineGate, hasOpenGateRerun, t,
  onPreview, onEditInEditor, onDiscard, onAdopt, onInlineGate, onOpenGateRerun, onActionFeedback, onRunStage6Polish,
}: {
  projectPath: string
  draft: ChapterDraft
  discardingId: string | null
  gatingId: string | null
  hasInlineGate: boolean
  hasOpenGateRerun: boolean
  t: DraftDockTranslate
  onPreview: (d: ChapterDraft) => void
  onEditInEditor: (d: ChapterDraft) => void
  onDiscard: (d: ChapterDraft) => void
  onAdopt: (d: ChapterDraft) => void
  onInlineGate: (d: ChapterDraft) => void
  onOpenGateRerun?: () => void
  onActionFeedback: (tone: NoteTone, message: string, shouldReload: boolean) => void
  onRunStage6Polish?: ChapterDraftDockProps["onRunStage6Polish"]
}) {
  const gateStatus = getDraftGateStatus(draft)
  const wordCount = draft.content.replace(/\s/g, "").length
  const createdLabel = formatDraftCreatedAt(draft.createdAt)
  return (
    <li className="rounded border px-2 py-1.5" data-testid={`chapter-draft-${draft.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-medium">{draft.chapterName}</span>
        <span data-testid={`chapter-draft-gate-badge-${draft.id}`} data-gate-status={gateStatus} className={`rounded border px-1.5 py-0.5 text-[0.6875rem] font-medium ${GATE_BADGE_CLASSES[gateStatus]}`}>
          {t(GATE_BADGE_KEYS[gateStatus])}
        </span>
      </div>
      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>{draft.status === "saved" ? t("workspace.draftDock.statusSaved") : t("workspace.draftDock.statusPending")}</span>
        <span data-testid={`chapter-draft-words-${draft.id}`}>{t("mainControl.draftWords", { count: wordCount })}</span>
        {createdLabel ? <span data-testid={`chapter-draft-time-${draft.id}`}>{createdLabel}</span> : null}
      </div>
      {draft.partial ? (
        <div className="mt-1 rounded border border-warning/40 bg-warning/10 px-1.5 py-1 text-warning-foreground" data-testid={`chapter-draft-partial-${draft.id}`}>
          {t("mainControl.draftPartialHint")}
        </div>
      ) : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <button type="button" className="rounded border border-border px-2 py-1 text-xs hover:bg-accent" data-testid={`chapter-draft-preview-${draft.id}`} onClick={() => onPreview(draft)}>
          {t("mainControl.draftPreview")}
        </button>
        {draft.status !== "saved" && gateStatus === "partial" ? (
          <button type="button" className="rounded border border-primary/60 px-2 py-1 text-xs text-primary hover:bg-accent" data-testid={`chapter-draft-edit-${draft.id}`} onClick={() => onEditInEditor(draft)}>
            {t("mainControl.draftEditInEditor")}
          </button>
        ) : null}
        {draft.status !== "saved" ? (
          <button type="button" disabled={discardingId !== null} className="rounded border border-destructive/50 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-40" data-testid={`chapter-draft-discard-${draft.id}`} onClick={() => onDiscard(draft)}>
            {t("mainControl.draftDiscard")}
          </button>
        ) : null}
        <DraftStage6PolishButton projectPath={projectPath} draft={draft} onDone={onActionFeedback} runPolish={onRunStage6Polish} />
        <DraftDockFuseExtendButton projectPath={projectPath} draft={draft} t={t} onDone={onActionFeedback} />
        {draft.status !== "saved" && !draftNeedsGateReview(draft) ? (
          <button type="button" className="rounded border px-2 py-1" data-testid={`chapter-draft-adopt-${draft.id}`} onClick={() => onAdopt(draft)}>
            {t("workspace.draftDock.adoptBtn")}
          </button>
        ) : null}
      </div>
      {draft.status !== "saved" && draftNeedsGateReview(draft) ? (
        <div className="mt-1 space-y-1">
          <p className="text-xs text-muted-foreground" data-testid={`chapter-draft-gate-${draft.id}`}>{t("mainControl.draftGateRequired")}</p>
          <div className="flex flex-wrap items-center gap-1">
            {hasInlineGate ? (
              <button type="button" disabled={gatingId !== null} className="rounded border border-primary/60 bg-primary/10 px-2 py-1 text-xs font-medium text-primary hover:bg-primary/20 disabled:opacity-40" data-testid={`chapter-draft-inline-gate-${draft.id}`} onClick={() => onInlineGate(draft)}>
                {gatingId === draft.id ? t("workspace.draftDock.inlineGateRunning") : t("workspace.draftDock.inlineGateBtn")}
              </button>
            ) : null}
            {hasOpenGateRerun && onOpenGateRerun ? (
              <button type="button" className="rounded border border-primary/60 px-2 py-1 text-xs text-primary hover:bg-accent" data-testid={`chapter-draft-gate-go-${draft.id}`} onClick={onOpenGateRerun}>
                {t("mainControl.draftGateGoRerun")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  )
}

function DraftDockConfirmPanel({
  pending, busy, t, onConfirm, onCompareDiff, onCancel,
}: {
  pending: PendingAdopt
  busy: boolean
  t: DraftDockTranslate
  onConfirm: () => void
  onCompareDiff: () => void
  onCancel: () => void
}) {
  const titleId = useId()
  const descId = useId()
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelBtnRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onCancelRef.current()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      prevFocused?.focus?.()
    }
  }, [])

  return (
    <div
      role="alertdialog"
      data-inline-alert="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      className="rounded border border-warning/40 bg-warning/10 p-2"
      data-testid="chapter-draft-confirm"
    >
      <p id={titleId} className="sr-only">
        {t("workspace.draftDock.confirmDialogTitle")}
      </p>
      <p id={descId}>
        {t("workspace.draftDock.confirmTargetPrompt", { chapter: pending.draft.chapterName, target: pending.target })}
        {pending.occupied
          ? t("workspace.draftDock.confirmOccupiedHint")
          : t("workspace.draftDock.confirmSafeHint")}
      </p>
      {pending.draft.partial ? (
        <p className="mt-1 text-warning-foreground" data-testid="chapter-draft-confirm-partial">
          {t("workspace.draftDock.confirmPartialHint")}
        </p>
      ) : null}
      <div className="mt-1 flex flex-wrap gap-1">
        <button type="button" className="rounded border px-2 py-1 disabled:opacity-40" data-testid="chapter-draft-confirm-accept" disabled={busy || draftNeedsGateReview(pending.draft)} onClick={onConfirm}>
          {t("workspace.draftDock.confirmAcceptBtn")}
        </button>
        <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent" data-testid="chapter-draft-confirm-diff" onClick={onCompareDiff}>
          {t("mainControl.draftCompareDiff")}
        </button>
        <button ref={cancelBtnRef} type="button" className="rounded border px-2 py-1" data-testid="chapter-draft-confirm-cancel" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </div>
    </div>
  )
}

function DraftDockNoteBlock({
  note, settled, noteTone, t, onOpenMemory,
}: {
  note: string
  settled: boolean
  noteTone: NoteTone
  t: DraftDockTranslate
  onOpenMemory?: () => void
}) {
  if (!settled && noteTone !== "error") return <p data-testid="chapter-draft-note" role="status" aria-live="polite">{note}</p>
  const NoteToneIcon = NOTE_TONE_ICONS[noteTone]
  return (
    // ISS-20260709-018：草稿接受轻量庆祝 — 内联成功态，不弹窗、不抢焦点
    <p data-testid="chapter-draft-note" data-tone={noteTone} role="status" aria-live="polite" className={`flex items-center gap-1.5 rounded border px-2 py-1.5 ${NOTE_TONE_CLASS[noteTone]}`}>
      <NoteToneIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{note}</span>
      {noteTone === "success" && onOpenMemory ? (
        <button type="button" className="ml-auto shrink-0 underline underline-offset-2 hover:no-underline" data-testid="chapter-draft-open-memory" onClick={onOpenMemory}>
          {t("workspace.draftDock.openMemoryUpdates")}
        </button>
      ) : null}
    </p>
  )
}

function cancelPendingConfirmAction(projectPath: string, state: DockStateBundle, persistLifecycle: boolean): void {
  const cancellingId = state.pending?.draft.id
  state.guards.current.adopt.invalidate(); state.guards.current.diff.invalidate(); state.setPending(null)
  if (persistLifecycle && cancellingId) {
    void cancelDraftConfirmation(projectPath, cancellingId).catch((err) => {
      logger.warn("chapter-draft-dock", "cancelDraftConfirmation failed (non-blocking)", { draftId: cancellingId, error: toErrorMessage(err) })
    })
  }
}

export function ChapterDraftDock({
  projectPath, selectedFile, onAdopted, alerts, onGenerateDraft, onOpenMemory, onOpenGateRerun,
  onOpenExtractSettings, onOpenSnapshotIngest, onRunInlineGenerate, onRunInlineGateReview,
  pendingApprovals = [], busyApprovalCallId = null, onApprovePendingWrite, onRejectPendingWrite,
  hideStagedSnapshots = false, memoryGapWarning: memoryGapWarningProp,
  onRunStage6Polish, pendingReplanEntries, onApplyReplan,
  listDrafts = listChapterDrafts, acceptDraft = acceptChapterDraft, discardDraft = discardChapterDraft,
  readTargetFile = readFile, adoptAndIngest, pathExists = fileExists,
}: ChapterDraftDockProps) {
  const { t } = useTranslation()
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const state = useChapterDraftDockState(projectPath, listDrafts, dataVersion, t)
  const memoryGapProbe = useDraftDockMemoryGapProbe(
    projectPath,
    state.drafts,
    dataVersion,
    Boolean(projectPath) && listDrafts === listChapterDrafts && memoryGapWarningProp === undefined,
  )
  const effectiveMemoryGapWarning = memoryGapWarningProp !== undefined ? memoryGapWarningProp : memoryGapProbe.warning
  const effectiveBusyApprovalCallId = busyApprovalCallId ?? state.localBusyApprovalId
  const inlineActions = useDraftDockInlineActions({
    state, effectiveBusyApprovalCallId, onRunInlineGenerate, onRunInlineGateReview,
    onApprovePendingWrite, onRejectPendingWrite, bumpDataVersion,
  })

  if (!projectPath) {
    return (
      <p className="p-2 text-xs text-muted-foreground">
        {t("workspace.draftDock.openBookFirst")}
      </p>
    )
  }

  const handleAuxFeedback = (tone: NoteTone, message: string, shouldReload: boolean) => {
    state.setSettled(false); state.setNoteTone(tone); state.setLastIngestStatus(null); state.setNote(message)
    if (shouldReload) { state.setReloadKey((k) => k + 1); bumpDataVersion?.() }
  }

  return (
    <div className="space-y-2 p-2 text-xs" data-testid="chapter-draft-dock">
      {alerts && alerts.critical + alerts.warning > 0 ? (
        <p className={alerts.critical > 0 ? "rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-destructive" : "rounded border border-warning/40 bg-warning/10 px-2 py-1 text-warning-foreground"} data-testid="chapter-draft-continuity-alert">
          {t("workspace.draftDock.continuityAlert", { critical: alerts.critical, warning: alerts.warning })}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <p className="font-medium">{t("workspace.draftDock.title")}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <ChapterDraftDockBatchAccept
            projectPath={projectPath}
            drafts={state.drafts}
            adoptAndIngest={adoptAndIngest}
            onAdopted={onAdopted}
            onDone={handleAuxFeedback}
          />
          <DraftDockHeaderArchiveButton
            projectPath={projectPath}
            drafts={state.drafts}
            readyDraftIds={memoryGapProbe.readyDraftIds}
            formalChapterNumbers={memoryGapProbe.formalChapterNumbers}
            t={t}
            onDone={handleAuxFeedback}
          />
        </div>
      </div>
      <ChapterDraftDockMemoryGapWarning
        warning={effectiveMemoryGapWarning}
        onOpenMemory={onOpenMemory}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />
      {onRunInlineGenerate ? (
        <DraftDockInlineGenerateBox
          t={t} inlineGoal={state.inlineGoal} generating={state.generating}
          onGoalChange={state.setInlineGoal} onGenerate={() => void inlineActions.runInlineGenerate()}
          onOpenWorkspaceGenerate={onGenerateDraft}
        />
      ) : null}
      {state.inlineFeedback ? (
        <p role="status" aria-live="polite" data-testid="chapter-draft-inline-feedback" data-tone={state.inlineFeedback.tone} className={`rounded border px-2 py-1 ${NOTE_TONE_CLASS[state.inlineFeedback.tone]}`}>
          {state.inlineFeedback.text}
        </p>
      ) : null}
      <ChapterDraftPendingApproval steps={pendingApprovals} busyCallId={effectiveBusyApprovalCallId} onApprove={inlineActions.handleApprovePending} onReject={inlineActions.handleRejectPending} />
      {state.drafts.length === 0 ? (
        <div className="space-y-1.5 rounded border border-dashed px-2 py-2 text-muted-foreground" data-testid="chapter-draft-empty">
          <p>{t("workspace.draftDock.emptyTitle")}</p>
          <p>{t("workspace.draftDock.emptyHint")}</p>
          {!onRunInlineGenerate && onGenerateDraft ? (
            <button type="button" className="rounded bg-primary px-2 py-1 font-medium text-primary-foreground hover:bg-primary/90" data-testid="chapter-draft-empty-generate" onClick={onGenerateDraft}>
              {t("workspace.draftDock.openWorkspaceGenerate")}
            </button>
          ) : null}
        </div>
      ) : null}
      <ul className="space-y-1.5">
        {state.drafts.map((draft) => (
          <DraftDockListItem
            key={draft.id} projectPath={projectPath} draft={draft} discardingId={state.discardingId} gatingId={state.gatingId}
            hasInlineGate={Boolean(onRunInlineGateReview)} hasOpenGateRerun={Boolean(onOpenGateRerun)} t={t}
            onPreview={(d) => { state.guards.current.diff.invalidate(); state.setDialogState({ open: true, mode: "preview", draft: d, targetPath: null, existingContent: null, loading: false, error: null }) }}
            onEditInEditor={(d) => { const root = normalizePath(projectPath).replace(/\/+$/, ""); setSelectedFile?.(`${root}/${DRAFTS_DIR}/${d.id}.md`); setActiveView?.("wiki") }}
            onDiscard={(d) => void discardDraftAction(d, projectPath, discardDraft, state, t, bumpDataVersion)}
            onAdopt={(d) => void askAdoptDraftAction(d, projectPath, selectedFile, pathExists, state, t, listDrafts === listChapterDrafts)}
            onInlineGate={(d) => void inlineActions.runInlineGate(d)} onOpenGateRerun={onOpenGateRerun}
            onActionFeedback={handleAuxFeedback}
            onRunStage6Polish={onRunStage6Polish}
          />
        ))}
      </ul>
      {state.pending ? (
        <DraftDockConfirmPanel
          pending={state.pending} busy={state.busy} t={t}
          onConfirm={() => void executeDraftConfirmAdopt({ state, t, adoptAndIngest, acceptDraft, bumpDataVersion, onAdopted })}
          onCompareDiff={() => state.pending && void openDraftOverwriteDiffAction(state.pending, readTargetFile, state, t)}
          onCancel={() => cancelPendingConfirmAction(projectPath, state, listDrafts === listChapterDrafts)}
        />
      ) : null}
      <DraftPreviewDiffDialog
        open={state.dialogState.open}
        onOpenChange={(open) => { if (!open) state.guards.current.diff.invalidate(); state.setDialogState((prev) => ({ ...prev, open, loading: open ? prev.loading : false })) }}
        mode={state.dialogState.mode} draft={state.dialogState.draft} targetPath={state.dialogState.targetPath}
        existingContent={state.dialogState.existingContent} loading={state.dialogState.loading} error={state.dialogState.error}
      />
      <PostAcceptReplanCard projectPath={projectPath} entries={pendingReplanEntries} onApplyReplan={onApplyReplan} onDone={handleAuxFeedback} />
      {state.note ? <DraftDockNoteBlock note={state.note} settled={state.settled} noteTone={state.noteTone} t={t} onOpenMemory={onOpenMemory} /> : null}
      {!hideStagedSnapshots ? (
        <StagedSnapshotsPanel
          open={Boolean(projectPath)}
          projectPath={projectPath}
          testIdPrefix="dock"
          onOpenSnapshotIngest={onOpenSnapshotIngest}
        />
      ) : null}
      <ChapterDraftIngestGuidance ingestStatus={state.lastIngestStatus} onOpenExtractSettings={onOpenExtractSettings} onOpenSnapshotIngest={onOpenSnapshotIngest} />
    </div>
  )
}
