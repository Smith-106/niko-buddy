import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { CheckCircle2, CircleAlert, CircleX, type LucideIcon } from "lucide-react"
import { fileExists, readFile } from "@/commands/fs"
import {
  DRAFTS_DIR,
  acceptChapterDraft,
  discardChapterDraft,
  draftNeedsGateReview,
  getDraftGateStatus,
  resolveChapterDraftAdoptionTarget,
  listChapterDrafts,
  readDraftChapterNumber,
  type AcceptDraftAndIngestResult,
  type AcceptDraftIngestStatus,
  type ChapterDraft,
  type DraftGateStatus,
  type MainControlStep,
} from "@/lib/novel"
import { formatMemoryIngest } from "@/lib/novel"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { ChapterDraftIngestGuidance } from "@/components/novel/chapter-draft-ingest-guidance"
import { DraftPreviewDiffDialog } from "@/components/novel/draft-preview-diff-dialog"
import { createDraftDialogGuard } from "@/components/novel/draft-dialog-guard"
import { ChapterDraftPendingApproval } from "./chapter-draft-pending-approval"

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
}

interface PendingAdopt {
  draft: ChapterDraft
  target: string
  occupied: boolean
}

export function ChapterDraftDock({
  projectPath,
  selectedFile,
  onAdopted,
  alerts,
  onGenerateDraft,
  onOpenMemory,
  onOpenGateRerun,
  onOpenExtractSettings,
  onOpenSnapshotIngest,
  onRunInlineGenerate,
  onRunInlineGateReview,
  pendingApprovals = [],
  busyApprovalCallId = null,
  onApprovePendingWrite,
  onRejectPendingWrite,
  listDrafts = listChapterDrafts,
  acceptDraft = acceptChapterDraft,
  discardDraft = discardChapterDraft,
  readTargetFile = readFile,
  adoptAndIngest,
  pathExists = fileExists,
}: ChapterDraftDockProps) {
  const { t } = useTranslation()
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [drafts, setDrafts] = useState<ChapterDraft[]>([])
  const [pending, setPending] = useState<PendingAdopt | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // 成功态由显式 state 驱动（不比对文案）：默认路径成功、注入路径 resolve、
  // 以及「已落盘但回填抛错」三条路都置 true，庆祝块与「查看记忆更新」入口才出现。
  const [settled, setSettled] = useState(false)
  // 与 settled 正交：settled 只说「已落盘」，语气由回填四态决定（跳过/失败不得用成功语气）。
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
  const [dialogState, setDialogState] = useState<{
    open: boolean
    mode: "preview" | "diff"
    draft: ChapterDraft | null
    targetPath: string | null
    existingContent: string | null
    loading: boolean
    error: string | null
  }>({
    open: false,
    mode: "preview",
    draft: null,
    targetPath: null,
    existingContent: null,
    loading: false,
    error: null,
  })

  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const adoptGuardRef = useRef(createDraftDialogGuard())
  const confirmAdoptGuardRef = useRef(createDraftDialogGuard())
  const discardGuardRef = useRef(createDraftDialogGuard())
  const diffGuardRef = useRef(createDraftDialogGuard())
  const inlineGenerateGuardRef = useRef(createDraftDialogGuard())
  const inlineGateGuardRef = useRef(createDraftDialogGuard())
  const pendingApprovalGuardRef = useRef(createDraftDialogGuard())

  useEffect(() => {
    mountedRef.current = true
    const adoptGuard = adoptGuardRef.current
    const confirmAdoptGuard = confirmAdoptGuardRef.current
    const discardGuard = discardGuardRef.current
    const diffGuard = diffGuardRef.current
    const inlineGenerateGuard = inlineGenerateGuardRef.current
    const inlineGateGuard = inlineGateGuardRef.current
    const pendingApprovalGuard = pendingApprovalGuardRef.current
    return () => {
      mountedRef.current = false
      adoptGuard.invalidate()
      confirmAdoptGuard.invalidate()
      discardGuard.invalidate()
      diffGuard.invalidate()
      inlineGenerateGuard.invalidate()
      inlineGateGuard.invalidate()
      pendingApprovalGuard.invalidate()
    }
  }, [])

  useEffect(() => {
    adoptGuardRef.current.invalidate()
    confirmAdoptGuardRef.current.invalidate()
    discardGuardRef.current.invalidate()
    diffGuardRef.current.invalidate()
    inlineGenerateGuardRef.current.invalidate()
    inlineGateGuardRef.current.invalidate()
    pendingApprovalGuardRef.current.invalidate()
    setPending(null)
    setNote(null)
    setSettled(false)
    setNoteTone("success")
    setLastIngestStatus(null)
    setBusy(false)
    setDiscardingId(null)
    setGenerating(false)
    setGatingId(null)
    setLocalBusyApprovalId(null)
    setInlineFeedback(null)
    setInlineGoal("")
    setDialogState((prev) => (prev.open || prev.loading ? { ...prev, open: false, loading: false } : prev))
  }, [projectPath])

  useEffect(() => {
    if (!projectPath) return
    const activeProjectPath = projectPath
    let cancelled = false
    void listDrafts(activeProjectPath)
      .then((rows) => {
        // BLOCKING-3：默认隐藏已丢弃（status === "failed"）草稿
        if (!cancelled && mountedRef.current && projectPathRef.current === activeProjectPath) {
          setDrafts(rows.filter((row) => row.status !== "failed"))
        }
      })
      .catch((err) => {
        void err
        if (!cancelled && mountedRef.current && projectPathRef.current === activeProjectPath) {
          setNote(t("workspace.draftDock.loadFailed", { defaultValue: "草稿读不出来。" }))
        }
      })
    return () => {
      cancelled = true
    }
  }, [listDrafts, projectPath, reloadKey, dataVersion, t])

  async function askAdopt(draft: ChapterDraft): Promise<void> {
    // 第一步只展开确认面板：不写盘、不 ingest；同时清掉上一轮的庆祝态与语气。
    const token = adoptGuardRef.current.begin()
    diffGuardRef.current.invalidate()
    setSettled(false)
    setNoteTone("success")
    setLastIngestStatus(null)
    let target = ""
    try {
      target = await resolveChapterDraftAdoptionTarget(projectPath, draft, selectedFile)
    } catch (error) {
      if (!mountedRef.current || !adoptGuardRef.current.isCurrent(token)) return
      setLastIngestStatus(null)
      setNote(error instanceof Error ? error.message : t("workspace.draftDock.resolveTargetFailed", { defaultValue: "不能确定正式章位置" }))
      return
    }
    if (!mountedRef.current || !adoptGuardRef.current.isCurrent(token)) return
    const occupied = await pathExists(target).catch((err) => {
      void err
      return true
    })
    if (!mountedRef.current || !adoptGuardRef.current.isCurrent(token)) return
    setPending({ draft, target, occupied })
    setNote(null)
  }

  function openPreview(draft: ChapterDraft): void {
    diffGuardRef.current.invalidate()
    setDialogState({
      open: true,
      mode: "preview",
      draft,
      targetPath: null,
      existingContent: null,
      loading: false,
      error: null,
    })
  }

  async function openOverwriteDiff(targetPending: PendingAdopt): Promise<void> {
    const token = diffGuardRef.current.begin()
    if (!targetPending.occupied) {
      setDialogState({
        open: true,
        mode: "diff",
        draft: targetPending.draft,
        targetPath: targetPending.target,
        existingContent: null,
        loading: false,
        error: null,
      })
      return
    }
    setDialogState({
      open: true,
      mode: "diff",
      draft: targetPending.draft,
      targetPath: targetPending.target,
      existingContent: null,
      loading: true,
      error: null,
    })
    try {
      const existing = await readTargetFile(targetPending.target)
      if (!mountedRef.current || !diffGuardRef.current.isCurrent(token)) return
      setDialogState((prev) => ({
        ...prev,
        existingContent: existing,
        loading: false,
      }))
    } catch (err) {
      if (!mountedRef.current || !diffGuardRef.current.isCurrent(token)) return
      setDialogState((prev) => ({
        ...prev,
        loading: false,
        error: t("mainControl.draftDiffLoadFailed", { message: toErrorMessage(err) }),
      }))
    }
  }

  function handleEditDraftInEditor(draft: ChapterDraft): void {
    if (!projectPath) return
    const root = normalizePath(projectPath).replace(/\/+$/, "")
    const draftPath = `${root}/${DRAFTS_DIR}/${draft.id}.md`
    setSelectedFile?.(draftPath)
    setActiveView?.("wiki")
  }

  async function handleDiscardDraft(draft: ChapterDraft): Promise<void> {
    if (!projectPath || discardingId) return
    const discardProjectPath = projectPathRef.current
    const token = discardGuardRef.current.begin()
    const isStale = () =>
      !mountedRef.current ||
      !discardGuardRef.current.isCurrent(token) ||
      projectPathRef.current !== discardProjectPath
    setDiscardingId(draft.id)
    setSettled(false)
    setLastIngestStatus(null)
    try {
      // BLOCKING-3：必须经 discardChapterDraft 原子标废，严禁调 deleteFile
      await discardDraft(discardProjectPath, draft.id)
      if (isStale()) return
      if (pending?.draft.id === draft.id) setPending(null)
      setNoteTone("warning")
      setNote(t("mainControl.draftDiscarded", { name: draft.chapterName }))
      setReloadKey((key) => key + 1)
      bumpDataVersion?.()
    } catch (err) {
      if (isStale()) return
      setNoteTone("error")
      setNote(t("mainControl.draftDiscardFailed", { message: toErrorMessage(err) }))
    } finally {
      if (!isStale()) {
        setDiscardingId(null)
      }
    }
  }

  async function confirmAdopt(): Promise<void> {
    /* v8 ignore next -- 台账 chapter-draft-dock.tsx L81：确认块整体在 `{pending ? ...}` 内渲染（L155），`!pending` 不可达；`busy` 由 disabled={busy}（L166）挡住 */
    if (!pending || busy) return
    if (draftNeedsGateReview(pending.draft)) return
    const adoptProjectPath = projectPathRef.current
    const adoptPending = pending
    const token = confirmAdoptGuardRef.current.begin()
    const isStale = () =>
      !mountedRef.current ||
      !confirmAdoptGuardRef.current.isCurrent(token) ||
      projectPathRef.current !== adoptProjectPath
    setBusy(true)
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
          onAcceptSettled: () => {
            acceptSettled = true
          },
        })
        if (isStale()) return
        setPending(null)
        setSettled(true)
        setNoteTone(
          outcome.failReason === "memory_pending" || outcome.failReason === "not_final"
            ? "warning"
            : INGEST_NOTE_TONES[outcome.ingest],
        )
        setNote(
          `${t("mainControl.draftAcceptDone", { path: outcome.formalChapterPath })} · ${formatMemoryIngest(t, outcome)}`,
        )
        setLastIngestStatus(outcome.ingest)
        setReloadKey((key) => key + 1)
        bumpDataVersion?.()
        onAdopted?.(outcome.formalChapterPath)
      } else {
        const result = await acceptDraft({
          projectPath: adoptProjectPath,
          draftId: adoptPending.draft.id,
          formalChapterPath: adoptPending.target,
          confirmed: true,
          expectedDraftContent: adoptPending.draft.content,
        })
        if (isStale()) return
        setPending(null)
        setSettled(true)
        setNoteTone("success")
        setNote(
          t("workspace.draftDock.adoptedFormal", { defaultValue: "已写入正式章。" }),
        )
        setLastIngestStatus(null)
        setReloadKey((key) => key + 1)
        bumpDataVersion?.()
        onAdopted?.(result.formalChapterPath)
      }
    } catch (error) {
      if (isStale()) return
      if (acceptSettled) {
        // 正文已落盘、只是回填抛错：如实呈现「已写入 + 回填失败」，不删除/不重写正式章（零回滚）。
        setPending(null)
        setSettled(true)
        setNoteTone("error")
        setNote(
          `${t("mainControl.draftAcceptDone", { path: adoptPending.target })} · ${t("mainControl.draftIngestFailed", { reason: toErrorMessage(error) })}`,
        )
        setLastIngestStatus(null)
        setReloadKey((key) => key + 1)
        bumpDataVersion?.()
        onAdopted?.(adoptPending.target)
      } else {
        setSettled(false)
        setLastIngestStatus(null)
        setNote(
          error instanceof Error
            ? error.message
            : t("workspace.draftDock.notAdopted", { defaultValue: "没有写入正式章" }),
        )
      }
    } finally {
      if (!isStale()) {
        setBusy(false)
      }
    }
  }

  async function runInlineGenerate(): Promise<void> {
    if (!onRunInlineGenerate || generating) return
    const guard = inlineGenerateGuardRef.current
    const token = guard.begin()
    setGenerating(true)
    setInlineFeedback(null)
    try {
      const result = await onRunInlineGenerate(inlineGoal.trim())
      if (!guard.isCurrent(token)) return
      setInlineFeedback({
        tone: result.ok ? "success" : "warning",
        text: result.message,
      })
      if (result.ok) {
        setInlineGoal("")
        setReloadKey((key) => key + 1)
        bumpDataVersion?.()
      }
    } catch (err) {
      if (!guard.isCurrent(token)) return
      setInlineFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : toErrorMessage(err),
      })
    } finally {
      if (guard.isCurrent(token)) setGenerating(false)
    }
  }

  async function runInlineGate(draft: ChapterDraft): Promise<void> {
    if (!onRunInlineGateReview || gatingId) return
    const guard = inlineGateGuardRef.current
    const token = guard.begin()
    setGatingId(draft.id)
    setInlineFeedback(null)
    try {
      const outcome = await onRunInlineGateReview(draft)
      if (!guard.isCurrent(token)) return
      setInlineFeedback({
        tone: outcome.passed ? "success" : outcome.status === "blocked" ? "error" : "warning",
        text: outcome.summary,
      })
      setReloadKey((key) => key + 1)
      bumpDataVersion?.()
    } catch (err) {
      if (!guard.isCurrent(token)) return
      setInlineFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : toErrorMessage(err),
      })
    } finally {
      if (guard.isCurrent(token)) setGatingId(null)
    }
  }

  const effectiveBusyApprovalCallId = busyApprovalCallId ?? localBusyApprovalId

  async function handleApprovePending(step: MainControlStep): Promise<void> {
    if (!onApprovePendingWrite || effectiveBusyApprovalCallId) return
    const guard = pendingApprovalGuardRef.current
    const token = guard.begin()
    setLocalBusyApprovalId(step.callId)
    try {
      const outcome = await onApprovePendingWrite(step)
      if (!guard.isCurrent(token)) return
      if (outcome && typeof outcome === "object") {
        if (outcome.message) {
          setInlineFeedback({
            tone: outcome.ok ? "success" : "warning",
            text: outcome.message,
          })
        }
        if (outcome.ok) {
          setReloadKey((key) => key + 1)
          bumpDataVersion?.()
        }
      }
    } catch (err) {
      if (!guard.isCurrent(token)) return
      setInlineFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : toErrorMessage(err),
      })
    } finally {
      if (guard.isCurrent(token)) setLocalBusyApprovalId(null)
    }
  }

  async function handleRejectPending(step: MainControlStep): Promise<void> {
    if (!onRejectPendingWrite || effectiveBusyApprovalCallId) return
    const guard = pendingApprovalGuardRef.current
    const token = guard.begin()
    setLocalBusyApprovalId(step.callId)
    try {
      const outcome = await onRejectPendingWrite(step)
      if (!guard.isCurrent(token)) return
      if (outcome && typeof outcome === "object" && outcome.message) {
        setInlineFeedback({
          tone: "warning",
          text: outcome.message,
        })
      }
    } catch (err) {
      if (!guard.isCurrent(token)) return
      setInlineFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : toErrorMessage(err),
      })
    } finally {
      if (guard.isCurrent(token)) setLocalBusyApprovalId(null)
    }
  }

  if (!projectPath) {
    return (
      <p className="p-2 text-xs text-muted-foreground">
        {t("workspace.draftDock.openBookFirst", {
          defaultValue: "先打开一本书，才能采纳草稿。",
        })}
      </p>
    )
  }

  const NoteToneIcon = NOTE_TONE_ICONS[noteTone]

  return (
    <div className="space-y-2 p-2 text-xs" data-testid="chapter-draft-dock">
      {/* Q14-B：草稿 dock 内连续性告警条（与 Dock 呼吸灯同源；无告警不渲染）。 */}
      {alerts && alerts.critical + alerts.warning > 0 ? (
        <p
          className={
            alerts.critical > 0
              ? "rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-destructive"
              : "rounded border border-warning/40 bg-warning/10 px-2 py-1 text-warning-foreground"
          }
          data-testid="chapter-draft-continuity-alert"
        >
          {t("workspace.draftDock.continuityAlert", {
            critical: alerts.critical,
            warning: alerts.warning,
            defaultValue: `连续性告警 严重${alerts.critical} · 提示${alerts.warning}`,
          })}
        </p>
      ) : null}
      <p className="font-medium">
        {t("workspace.draftDock.title", { defaultValue: "本章草稿" })}
      </p>
      {onRunInlineGenerate ? (
        <div
          className="space-y-1.5 rounded border border-border/60 bg-muted/20 p-2"
          data-testid="chapter-draft-inline-generate"
        >
          <input
            type="text"
            value={inlineGoal}
            disabled={generating}
            onChange={(e) => setInlineGoal(e.target.value)}
            placeholder={t("workspace.draftDock.inlineGoalPlaceholder", {
              defaultValue: "输入本章节拍或剧情目标（留空按当前章续写）…",
            })}
            aria-label={t("workspace.draftDock.inlineGoalPlaceholder", {
              defaultValue: "输入本章节拍或剧情目标（留空按当前章续写）…",
            })}
            data-testid="chapter-draft-inline-goal"
            className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={generating}
              onClick={() => void runInlineGenerate()}
              data-testid="chapter-draft-inline-generate-btn"
              className="rounded bg-primary px-2 py-1 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {generating
                ? t("workspace.draftDock.inlineGenerating", { defaultValue: "正在生成草稿…" })
                : t("workspace.draftDock.inlineGenerateBtn", { defaultValue: "原地生成草稿" })}
            </button>
            {onGenerateDraft ? (
              <button
                type="button"
                className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
                data-testid="chapter-draft-open-workspace-generate"
                onClick={onGenerateDraft}
              >
                {t("workspace.draftDock.openWorkspaceGenerate", {
                  defaultValue: "去主控生成",
                })}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {inlineFeedback ? (
        <p
          role="status"
          aria-live="polite"
          data-testid="chapter-draft-inline-feedback"
          data-tone={inlineFeedback.tone}
          className={`rounded border px-2 py-1 ${NOTE_TONE_CLASS[inlineFeedback.tone]}`}
        >
          {inlineFeedback.text}
        </p>
      ) : null}
      <ChapterDraftPendingApproval
        steps={pendingApprovals}
        busyCallId={effectiveBusyApprovalCallId}
        onApprove={handleApprovePending}
        onReject={handleRejectPending}
      />
      {drafts.length === 0 ? (
        <div className="space-y-1.5 rounded border border-dashed px-2 py-2 text-muted-foreground" data-testid="chapter-draft-empty">
          <p>{t("workspace.draftDock.emptyTitle", { defaultValue: "没有待采纳的章节草稿。" })}</p>
          <p>
            {t("workspace.draftDock.emptyHint", {
              defaultValue:
                "AI 写的章节会先放在这里，你点「采纳」后才写入正文并更新记忆。可以在主控或 AI 会话里让它写一章。",
            })}
          </p>
          {!onRunInlineGenerate && onGenerateDraft ? (
            <button
              type="button"
              className="rounded bg-primary px-2 py-1 font-medium text-primary-foreground hover:bg-primary/90"
              data-testid="chapter-draft-empty-generate"
              onClick={onGenerateDraft}
            >
              {t("workspace.draftDock.openWorkspaceGenerate", {
                defaultValue: "去主控生成",
              })}
            </button>
          ) : null}
        </div>
      ) : null}
      <ul className="space-y-1.5">
        {drafts.map((draft) => {
          const gateStatus = getDraftGateStatus(draft)
          const wordCount = draft.content.replace(/\s/g, "").length
          const createdLabel = formatDraftCreatedAt(draft.createdAt)
          return (
            <li key={draft.id} className="rounded border px-2 py-1.5" data-testid={`chapter-draft-${draft.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium">{draft.chapterName}</span>
                <span
                  data-testid={`chapter-draft-gate-badge-${draft.id}`}
                  data-gate-status={gateStatus}
                  className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${GATE_BADGE_CLASSES[gateStatus]}`}
                >
                  {t(GATE_BADGE_KEYS[gateStatus])}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-muted-foreground">
                <span>
                  {draft.status === "saved"
                    ? t("workspace.draftDock.statusSaved", { defaultValue: "已写入正式章" })
                    : t("workspace.draftDock.statusPending", { defaultValue: "尚未写入正式章" })}
                </span>
                <span data-testid={`chapter-draft-words-${draft.id}`}>
                  {t("mainControl.draftWords", { count: wordCount })}
                </span>
                {createdLabel ? (
                  <span data-testid={`chapter-draft-time-${draft.id}`}>{createdLabel}</span>
                ) : null}
              </div>
              {draft.partial ? (
                <div
                  className="mt-1 rounded border border-warning/40 bg-warning/10 px-1.5 py-1 text-warning-foreground"
                  data-testid={`chapter-draft-partial-${draft.id}`}
                >
                  {t("mainControl.draftPartialHint")}
                </div>
              ) : null}
              <div className="mt-1.5 flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  className="rounded border border-border px-2 py-1 text-xs hover:bg-accent"
                  data-testid={`chapter-draft-preview-${draft.id}`}
                  onClick={() => openPreview(draft)}
                >
                  {t("mainControl.draftPreview")}
                </button>
                {draft.status !== "saved" && gateStatus === "partial" ? (
                  <>
                    <button
                      type="button"
                      className="rounded border border-primary/60 px-2 py-1 text-xs text-primary hover:bg-accent"
                      data-testid={`chapter-draft-edit-${draft.id}`}
                      onClick={() => handleEditDraftInEditor(draft)}
                    >
                      {t("mainControl.draftEditInEditor")}
                    </button>
                    <button
                      type="button"
                      disabled={discardingId !== null}
                      className="rounded border border-destructive/50 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-40"
                      data-testid={`chapter-draft-discard-${draft.id}`}
                      onClick={() => void handleDiscardDraft(draft)}
                    >
                      {t("mainControl.draftDiscard")}
                    </button>
                  </>
                ) : null}
                {draft.status !== "saved" && !draftNeedsGateReview(draft) ? (
                  <button
                    type="button"
                    className="rounded border px-2 py-1"
                    data-testid={`chapter-draft-adopt-${draft.id}`}
                    onClick={() => void askAdopt(draft)}
                  >
                    {t("workspace.draftDock.adoptBtn", { defaultValue: "采纳" })}
                  </button>
                ) : null}
              </div>
              {draft.status !== "saved" && draftNeedsGateReview(draft) ? (
                <div className="mt-1 space-y-1">
                  <p className="text-xs text-muted-foreground" data-testid={`chapter-draft-gate-${draft.id}`}>
                    {t("mainControl.draftGateRequired")}
                  </p>
                  <div className="flex flex-wrap items-center gap-1">
                    {onRunInlineGateReview ? (
                      <button
                        type="button"
                        disabled={gatingId !== null}
                        className="rounded border border-primary/60 bg-primary/10 px-2 py-1 text-xs font-medium text-primary hover:bg-primary/20 disabled:opacity-40"
                        data-testid={`chapter-draft-inline-gate-${draft.id}`}
                        onClick={() => void runInlineGate(draft)}
                      >
                        {gatingId === draft.id
                          ? t("workspace.draftDock.inlineGateRunning", { defaultValue: "复核中…" })
                          : t("workspace.draftDock.inlineGateBtn", { defaultValue: "原地复核门控" })}
                      </button>
                    ) : null}
                    {onOpenGateRerun ? (
                      <button
                        type="button"
                        className="rounded border border-primary/60 px-2 py-1 text-xs text-primary hover:bg-accent"
                        data-testid={`chapter-draft-gate-go-${draft.id}`}
                        onClick={onOpenGateRerun}
                      >
                        {t("mainControl.draftGateGoRerun")}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
      {pending ? (
        <div className="rounded border border-warning/40 bg-warning/10 p-2" data-testid="chapter-draft-confirm">
          <p>
            {t("workspace.draftDock.confirmTargetPrompt", {
              chapter: pending.draft.chapterName,
              target: pending.target,
              defaultValue: "确认后才把「{{chapter}}」写入 {{target}}。",
            })}
            {pending.occupied
              ? t("workspace.draftDock.confirmOccupiedHint", {
                  defaultValue: "这个文件已存在，会覆盖。",
                })
              : t("workspace.draftDock.confirmSafeHint", {
                  defaultValue: "确认前不会写入。",
                })}
          </p>
          {pending.draft.partial ? (
            <p className="mt-1 text-warning-foreground" data-testid="chapter-draft-confirm-partial">
              {t("workspace.draftDock.confirmPartialHint", {
                defaultValue: "这份草稿是截断稿，正文可能不完整；采纳会把不完整正文写进正式章。",
              })}
            </p>
          ) : null}
          <div className="mt-1 flex flex-wrap gap-1">
            <button
              type="button"
              className="rounded border px-2 py-1 disabled:opacity-40"
              data-testid="chapter-draft-confirm-accept"
              disabled={busy || draftNeedsGateReview(pending.draft)}
              onClick={() => void confirmAdopt()}
            >
              {t("workspace.draftDock.confirmAcceptBtn", { defaultValue: "确认采纳" })}
            </button>
            <button
              type="button"
              className="rounded border border-border px-2 py-1 hover:bg-accent"
              data-testid="chapter-draft-confirm-diff"
              onClick={() => void openOverwriteDiff(pending)}
            >
              {t("mainControl.draftCompareDiff")}
            </button>
            <button
              type="button"
              className="rounded border px-2 py-1"
              data-testid="chapter-draft-confirm-cancel"
              onClick={() => {
                adoptGuardRef.current.invalidate()
                diffGuardRef.current.invalidate()
                setPending(null)
              }}
            >
              {t("common.cancel", { defaultValue: "取消" })}
            </button>
          </div>
        </div>
      ) : null}
      <DraftPreviewDiffDialog
        open={dialogState.open}
        onOpenChange={(open) => {
          if (!open) diffGuardRef.current.invalidate()
          setDialogState((prev) => ({ ...prev, open, loading: open ? prev.loading : false }))
        }}
        mode={dialogState.mode}
        draft={dialogState.draft}
        targetPath={dialogState.targetPath}
        existingContent={dialogState.existingContent}
        loading={dialogState.loading}
        error={dialogState.error}
      />
      {note ? (
        settled ? (
          // ISS-20260709-018：草稿接受轻量庆祝 — 内联成功态，不弹窗、不抢焦点、
          // role=status + aria-live polite 播报，文案语义不变，仅加视觉反馈。
          // 语气按回填四态分层：只有 ingest=ok 用绿色庆祝块；skipped-*/failed 用警示/错误块，
          // 「正文已落盘」的事实仍由文案承载，不因降级而丢失。
          <p
            data-testid="chapter-draft-note"
            data-tone={noteTone}
            role="status"
            aria-live="polite"
            className={`flex items-center gap-1.5 rounded border px-2 py-1.5 ${NOTE_TONE_CLASS[noteTone]}`}
          >
            <NoteToneIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{note}</span>
            {noteTone === "success" && onOpenMemory ? (
              <button
                type="button"
                className="ml-auto shrink-0 underline underline-offset-2 hover:no-underline"
                data-testid="chapter-draft-open-memory"
                onClick={onOpenMemory}
              >
                查看记忆更新
              </button>
            ) : null}
          </p>
        ) : (
          <p data-testid="chapter-draft-note" role="status" aria-live="polite">{note}</p>
        )
      ) : null}
      <ChapterDraftIngestGuidance
        ingestStatus={lastIngestStatus}
        onOpenExtractSettings={onOpenExtractSettings}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />
    </div>
  )
}
