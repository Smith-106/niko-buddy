import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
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
import { toErrorMessage } from "@/lib/utils"

/**
 * DoctorPanel — 项目医生整链诊断面板（65 号共识 G2 挂载：形态轴 F7 消费侧）。
 *
 * 边界：`runProjectDoctor` 只读 IO（不写任何文件）；extras 由调用方
 * 从现有 store 状态聚合（canonDualWriteEnabled / ftsIndexReady / budgetTasks）；
 * 零 LLM。需要处理的发现单独列出，正常项收成一行，不再整段预格式化文本。
 */
const DEFAULT_VISIBLE_FINDING_DETAILS = 5

function FindingDetailsList({
  findingId,
  details,
}: {
  readonly findingId: string
  readonly details: readonly string[]
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  if (details.length === 0) return null
  const hasMore = details.length > DEFAULT_VISIBLE_FINDING_DETAILS
  const visible = expanded ? details : details.slice(0, DEFAULT_VISIBLE_FINDING_DETAILS)
  return (
    <div className="w-full pt-1 mt-1 border-t border-border/40 space-y-1">
      <ul
        className="space-y-0.5 pl-3 list-disc font-mono text-[11px] text-muted-foreground"
        data-testid={`doctor-finding-details-${findingId}`}
      >
        {visible.map((detail, idx) => (
          <li key={`${findingId}-detail-${idx}`} className="break-all">
            {detail}
          </li>
        ))}
      </ul>
      {hasMore ? (
        <button
          type="button"
          className="text-[11px] text-primary hover:underline pl-3"
          data-testid={`doctor-finding-details-toggle-${findingId}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? t("novel.doctor.collapseDetails")
            : t("novel.doctor.expandDetails", { count: details.length })}
        </button>
      ) : null}
    </div>
  )
}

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
            <li key={finding.id} className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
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
              </div>
              {finding.details && finding.details.length > 0 ? (
                <FindingDetailsList findingId={finding.id} details={finding.details} />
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

export function DoctorPanel(_props: { onSwitchProject?: () => void | Promise<void> } = {}) {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path)
  const [report, setReport] = useState<DoctorReport | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [healing, setHealing] = useState<string | null>(null)
  const [healNote, setHealNote] = useState<string | null>(null)
  const runSeqRef = useRef(0)

  const runDiagnosis = useCallback(async (pp: string) => {
    const extras = await collectDoctorExtras(pp)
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
        {healNote ? (
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
            {healNote}
          </p>
        ) : null}
      </div>
    </div>
  )
}
