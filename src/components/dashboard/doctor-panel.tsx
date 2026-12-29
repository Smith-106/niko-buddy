import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { CapabilityReplayDrawer } from "./capability-replay-drawer"
import { Stethoscope, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import { runProjectDoctor } from "@/lib/novel/governance"
import type { DoctorReport } from "@/lib/novel/governance"
import {
  collectDoctorExtras,
  safeBackfillLegacyFacts,
  safeRebuildFtsIndex,
  safeRunVectorReconcile,
  safeTriggerVectorCompaction,
} from "@/lib/doctor-extras"
import {
  computeOnboardingCompletionRate,
  readOnboardingFunnelMetrics,
  restartOnboardingWizard,
  type OnboardingFunnelMetrics,
  type WriterGenreTone,
} from "@/lib/onboarding-funnel"
import { toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"

const TONE_LABEL_KEYS: Record<WriterGenreTone, string> = {
  fantasy: "welcome.wizard.toneFantasy",
  mystery: "welcome.wizard.toneMystery",
  scifi: "welcome.wizard.toneScifi",
  realistic: "welcome.wizard.toneRealistic",
  general: "welcome.wizard.toneGeneral",
}

/**
 * DoctorPanel — 项目医生整链诊断面板（65 号共识 G2 挂载：形态轴 F7 消费侧）。
 *
 * 边界：`runProjectDoctor` 只读 IO（不写任何文件）；extras 由调用方
 * 从现有 store 状态聚合（canonDualWriteEnabled / ftsIndexReady / budgetTasks）；
 * 零 LLM。需要处理的发现单独列出，正常项收成一行，不再整段预格式化文本。
 */
function DoctorFindings({
  report,
  healing,
  onQuickHeal,
}: {
  readonly report: DoctorReport
  readonly healing?: string | null
  readonly onQuickHeal?: (kind: "fts" | "reconcile" | "backfill-legacy-facts") => void
}) {
  const { t } = useTranslation()
  const { problems, ok } = useMemo(() => {
    const nextProblems: DoctorReport["findings"] = []
    const nextOk: DoctorReport["findings"] = []
    for (const finding of report.findings) {
      if (finding.severity === "error" || finding.severity === "warn") nextProblems.push(finding)
      else if (finding.severity === "ok") nextOk.push(finding)
    }
    return { problems: nextProblems, ok: nextOk }
  }, [report.findings])
  const verdict =
    report.verdict === "critical"
      ? t("novel.doctor.verdictCritical")
      : report.verdict === "degraded"
        ? t("novel.doctor.verdictDegraded")
        : report.verdict === "healthy"
          ? t("novel.doctor.verdictHealthy")
          : report.verdict
  const verdictBadgeClass =
    report.verdict === "critical"
      ? "border-destructive/40 bg-destructive/15 text-destructive"
      : report.verdict === "degraded"
        ? "border-warning/40 bg-warning/15 text-warning-foreground"
        : "border-success/40 bg-success/15 text-success-foreground"
  const formatFindingName = (finding: DoctorReport["findings"][number]) =>
    finding.nameKey ? t(finding.nameKey, { defaultValue: finding.name }) : finding.name
  const formatFindingMessage = (finding: DoctorReport["findings"][number]) =>
    finding.messageKey
      ? t(finding.messageKey, { ...(finding.messageParams ?? {}), defaultValue: finding.message })
      : finding.message
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-2">
        <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${verdictBadgeClass}`}>
          {verdict}
          <span className="sr-only"> ({report.verdict})</span>
        </span>
      </div>
      {problems.length === 0 ? (
        <p className="text-muted-foreground">{t("novel.doctor.noProblems")}</p>
      ) : (
        <ul className="space-y-1.5">
          {problems.map((finding) => (
            <li key={finding.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs">
              <div>
                <span className="font-medium text-foreground">{formatFindingName(finding)}</span>
                <span className="text-muted-foreground">: {formatFindingMessage(finding)}</span>
              </div>
              {finding.actionKind === "rebuild-fts" && onQuickHeal ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  data-testid="doctor-quick-heal-fts"
                  disabled={Boolean(healing)}
                  onClick={() => onQuickHeal("fts")}
                >
                  {healing === "fts" ? t("novel.doctor.rebuildingFts") : t("novel.doctor.rebuildFts")}
                </Button>
              ) : finding.actionKind === "backfill-legacy-facts" && onQuickHeal ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  data-testid="doctor-quick-heal-legacy-facts"
                  disabled={Boolean(healing)}
                  onClick={() => onQuickHeal("backfill-legacy-facts")}
                >
                  {healing === "backfill-legacy-facts"
                    ? t("novel.doctor.backfillingLegacyFacts")
                    : t("novel.doctor.backfillLegacyFacts")}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {ok.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1 text-xs tabular-nums text-muted-foreground">
          <span>{t("novel.doctor.okCount", { count: ok.length })}</span>
          {ok?.map((finding) => {
            const label = formatFindingName(finding)
            return (
              <span key={finding.id || finding.name} className="inline-flex items-center rounded border border-border/50 bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{label}</span>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function DoctorOnboardingRow({
  onboardingFunnel,
  onReset,
  onReturnWelcome,
}: {
  onboardingFunnel: OnboardingFunnelMetrics | null
  onReset: () => void
  onReturnWelcome?: () => void
}) {
  const { t } = useTranslation()
  const summaryText = onboardingFunnel
    ? (() => {
        const summary = computeOnboardingCompletionRate(onboardingFunnel)
        const rate = summary.completionRate === null ? "—" : `${Math.round(summary.completionRate * 100)}%`
        return t("novel.doctor.onboardingSummary", {
          status: onboardingFunnel.completedAt
            ? t("novel.doctor.onboardingCompleted")
            : onboardingFunnel.skippedAt
              ? t("novel.doctor.onboardingSkipped")
              : t("novel.doctor.onboardingInProgress"),
          steps: onboardingFunnel.visitedSteps.length,
          tone: t(TONE_LABEL_KEYS[onboardingFunnel.selectedTone]),
          depth: t(`novel.settings.writerDepthProfiles.${onboardingFunnel.selectedDepthProfile}.label`),
          completedCount: summary.completed,
          skippedCount: summary.skipped,
          rate,
          resetCount: onboardingFunnel.resetCount ?? 0,
        })
      })()
    : t("novel.doctor.onboardingNotStarted")
  const milestoneCount = onboardingFunnel
    ? [
        onboardingFunnel.llmConfiguredAt,
        onboardingFunnel.firstProjectCreatedAt,
        onboardingFunnel.firstChapterCreatedAt,
      ].filter(Boolean).length
    : 0
  return (
    <div
      data-testid="doctor-onboarding-summary"
      className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums"
    >
      <span>{summaryText}</span>
      {onboardingFunnel && milestoneCount > 0 ? (
        <span
          data-testid="doctor-onboarding-milestones"
          className="inline-flex items-center rounded border border-border/50 bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
        >
          {t("novel.doctor.onboardingMilestones", { count: milestoneCount, total: 3 })}
        </span>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-xs"
        data-testid="doctor-onboarding-reset"
        onClick={onReset}
      >
        {t("novel.doctor.onboardingReset")}
      </Button>
      {onReturnWelcome ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs"
          data-testid="doctor-onboarding-open-welcome"
          onClick={onReturnWelcome}
        >
          {t("novel.doctor.onboardingOpenWelcome")}
        </Button>
      ) : null}
    </div>
  )
}

type DoctorHealKind = "fts" | "compaction" | "reconcile" | "backfill-legacy-facts"

async function runDoctorHealAction(
  kind: DoctorHealKind,
  projectPath: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): Promise<string> {
  if (kind === "fts") {
    const r = await safeRebuildFtsIndex(projectPath)
    return t("novel.doctor.ftsHealNote", { indexed: r.indexed, errors: r.errors.length })
  }
  if (kind === "compaction") {
    const r = await safeTriggerVectorCompaction(projectPath)
    return t("novel.doctor.compactHealNote", { ok: String(r.ok), detail: r.detail })
  }
  if (kind === "backfill-legacy-facts") {
    const r = await safeBackfillLegacyFacts(projectPath)
    return t("novel.doctor.backfillLegacyFactsNote", {
      ok: String(r.ok),
      detail: r.detail,
    })
  }
  const r = await safeRunVectorReconcile(projectPath)
  const detail = r.skipped ? t("novel.doctor.reconcileSkipped") : r.detail
  return t("novel.doctor.reconcileHealNote", { ok: String(r.ok), detail })
}

function triggerDoctorReturnToWelcome(params: {
  onSwitchProject?: () => void | Promise<void>
  setProject?: (p: null) => void
  setFileTree?: (t: never[]) => void
  setSelectedFile?: (p: null) => void
}): void {
  if (params.onSwitchProject) {
    void params.onSwitchProject()
    return
  }
  if (typeof window !== "undefined") {
    const ev = new CustomEvent("qmai:switch-project", { cancelable: true })
    window.dispatchEvent(ev)
    if (ev.defaultPrevented) return
  }
  // #126.2: 独立挂载无 App 监听时执行完整项目状态重置后再清空 project/fileTree/selectedFile
  void import("@/lib/reset-project-state")
    .then(({ resetProjectState }) => resetProjectState())
    .catch((err) => {
      toast.error(toErrorMessage(err))
    })
    .finally(() => {
      params.setProject?.(null)
      params.setFileTree?.([])
      params.setSelectedFile?.(null)
    })
}

export function DoctorPanel({ onSwitchProject }: { onSwitchProject?: () => void | Promise<void> } = {}) {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path)
  const setProject = useWikiStore((s) => (s as { setProject?: (p: null) => void }).setProject)
  const setFileTree = useWikiStore((s) => (s as { setFileTree?: (t: never[]) => void }).setFileTree)
  const setSelectedFile = useWikiStore((s) => (s as { setSelectedFile?: (p: null) => void }).setSelectedFile)
  const [report, setReport] = useState<DoctorReport | null>(null)
  const [onboardingFunnel, setOnboardingFunnel] = useState<OnboardingFunnelMetrics | null>(
    () => readOnboardingFunnelMetrics(),
  )
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [healing, setHealing] = useState<string | null>(null)
  const [healNote, setHealNote] = useState<string | null>(null)
  const runSeqRef = useRef(0)

  const runDiagnosis = useCallback(async (pp: string) => {
    const extras = await collectDoctorExtras(pp)
    setOnboardingFunnel(extras.onboardingFunnel ?? null)
    return runProjectDoctor(pp, extras)
  }, [])

  const run = useCallback(async () => {
    const seq = ++runSeqRef.current
    setRunning(true)
    setError(null)
    try {
      const r = await runDiagnosis(projectPath!)
      if (seq === runSeqRef.current) setReport(r)
    } catch (err) {
      if (seq === runSeqRef.current) setError(`${t("novel.doctor.failed")}: ${toErrorMessage(err)}`)
    } finally {
      if (seq === runSeqRef.current) setRunning(false)
    }
  }, [projectPath, runDiagnosis, t])

  const heal = useCallback(
    async (kind: DoctorHealKind) => {
      setHealing(kind)
      setHealNote(null)
      try {
        setHealNote(await runDoctorHealAction(kind, projectPath!, t))
        const seq = ++runSeqRef.current
        const r = await runDiagnosis(projectPath!)
        if (seq === runSeqRef.current) setReport(r)
      } catch (err) {
        setHealNote(toErrorMessage(err))
      } finally {
        setHealing(null)
      }
    },
    [projectPath, runDiagnosis, t],
  )

  // 项目打开/切换后自动跑一次（只读诊断，无副作用）；无项目时渲染空态提示
  useEffect(() => {
    if (!projectPath) return
    void run()
  }, [projectPath, run])

  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 p-4 doctor-panel" data-testid="doctor-panel">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <h3 className="flex items-center gap-2">
          <Stethoscope className="h-4 w-4" aria-hidden="true" />
          {t("novel.doctor.title")}
        </h3>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void run()}
          disabled={running || !projectPath}
          className="ml-auto"
          aria-label={t("novel.doctor.refresh")}
          title={t("novel.doctor.refresh")}
        >
          <RefreshCw className={`h-3 w-3 ${running ? "animate-spin" : ""}`} aria-hidden="true" />
        </Button>
      </div>
      <div className="space-y-2 pt-2">
        {error && (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        )}
        {report ? (
          <DoctorFindings
            report={report}
            healing={healing}
            onQuickHeal={projectPath ? (kind) => void heal(kind) : undefined}
          />
        ) : (
          <p className="text-sm text-muted-foreground">{projectPath ? t("novel.doctor.empty") : t("novel.doctor.noProject")}</p>
        )}
        {projectPath ? (
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="sm" variant="outline" disabled={!projectPath || healing !== null} onClick={() => void heal("fts")}>
              {healing === "fts" ? t("novel.doctor.rebuildingFts") : t("novel.doctor.rebuildFts")}
            </Button>
            <Button size="sm" variant="outline" disabled={!projectPath || healing !== null} onClick={() => void heal("compaction")}>
              {healing === "compaction" ? t("novel.doctor.compacting") : t("novel.doctor.vectorCompact")}
            </Button>
            <Button size="sm" variant="outline" disabled={!projectPath || healing !== null} onClick={() => void heal("reconcile")}>
              {healing === "reconcile" ? t("novel.doctor.reconciling") : t("novel.doctor.vectorReconcile")}
            </Button>
          </div>
        ) : null}
        <DoctorOnboardingRow
          onboardingFunnel={onboardingFunnel}
          onReset={() => {
            const next = restartOnboardingWizard()
            setOnboardingFunnel(next)
            toast.success(t("novel.doctor.onboardingResetDone"))
          }}
          onReturnWelcome={
            projectPath && (onSwitchProject || setProject)
              ? () => {
                  setOnboardingFunnel(restartOnboardingWizard())
                  triggerDoctorReturnToWelcome({ onSwitchProject, setProject, setFileTree, setSelectedFile })
                }
              : undefined
          }
        />
        {healNote ? (
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
            {healNote}
          </p>
        ) : null}
        {projectPath ? <CapabilityReplayDrawer /> : null}
      </div>
    </div>
  )
}
