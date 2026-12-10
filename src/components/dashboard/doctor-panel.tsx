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
function DoctorFindings({ report }: { readonly report: DoctorReport }) {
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
    report.verdict === "critical" ? "严重" : report.verdict === "degraded" ? "退化" : report.verdict === "healthy" ? "健康" : report.verdict
  const verdictBadgeClass =
    report.verdict === "critical"
      ? "border-destructive/40 bg-destructive/15 text-destructive"
      : report.verdict === "degraded"
        ? "border-warning/40 bg-warning/15 text-warning-foreground"
        : "border-success/40 bg-success/15 text-success-foreground"
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-2">
        <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${verdictBadgeClass}`}>
          {verdict}
          <span className="sr-only">（{report.verdict}）</span>
        </span>
      </div>
      {problems.length === 0 ? (
        <p className="text-muted-foreground">没有需要立刻处理的诊断</p>
      ) : (
        <ul className="space-y-1.5">
          {problems.map((finding) => (
            <li key={finding.id} className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs">
              <span className="font-medium text-foreground">{finding.name}</span>
              <span className="text-muted-foreground">：{finding.message}</span>
            </li>
          ))}
        </ul>
      )}
      {ok.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1 text-xs tabular-nums text-muted-foreground">
          <span>{ok.length} 项正常：</span>
          {ok?.map((finding) => (
            <span key={finding.name} className="inline-flex items-center rounded border border-border/50 bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{finding.name}</span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function DoctorPanel() {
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
    /* v8 ignore next -- 台账 doctor-panel.tsx：run 的 !projectPath 守卫不可达 —— 两个调用点都已前提阻断：挂载 effect 在下方 `if (!projectPath) return` 先判；刷新按钮 disabled={running || !projectPath} 使无项目时点击不触发。无项目时页面只渲染空态提示 */
    if (!projectPath) return
    const seq = ++runSeqRef.current
    setRunning(true)
    setError(null)
    try {
      const r = await runDiagnosis(projectPath)
      if (seq === runSeqRef.current) setReport(r)
    } catch (err) {
      if (seq === runSeqRef.current) setError(`${t("novel.doctor.failed")}：${toErrorMessage(err)}`)
    } finally {
      if (seq === runSeqRef.current) setRunning(false)
    }
  }, [projectPath, runDiagnosis, t])

  const heal = useCallback(
    async (kind: "fts" | "compaction" | "reconcile") => {
      /* v8 ignore next -- 台账 doctor-panel.tsx：heal 的 !projectPath || healing 守卫不可达 —— 三个调用点（FTS/向量压缩/向量对账按钮）全部 `disabled={!projectPath || healing !== null}`，两个析取项都被 disabled 属性提前挡住 */
      if (!projectPath || healing) return
      setHealing(kind)
      setHealNote(null)
      try {
        if (kind === "fts") {
          const r = await safeRebuildFtsIndex(projectPath)
          setHealNote(`FTS重建 indexed=${r.indexed} errors=${r.errors.length}`)
        } else if (kind === "compaction") {
          const r = await safeTriggerVectorCompaction(projectPath)
          setHealNote(`向量压缩 ok=${r.ok} ${r.detail}`)
        } else {
          const r = await safeRunVectorReconcile(projectPath)
          setHealNote(`向量对账 ok=${r.ok} ${r.detail}`)
        }
        const seq = ++runSeqRef.current
        const r = await runDiagnosis(projectPath)
        if (seq === runSeqRef.current) setReport(r)
      } catch (err) {
        setHealNote(toErrorMessage(err))
      } finally {
        setHealing(null)
      }
    },
    [projectPath, healing, runDiagnosis],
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
          <DoctorFindings report={report} />
        ) : (
          <p className="text-sm text-muted-foreground">{projectPath ? t("novel.doctor.empty") : t("novel.doctor.noProject")}</p>
        )}
        {projectPath ? (
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="sm" variant="outline" disabled={!projectPath || healing !== null} onClick={() => void heal("fts")}>
              {healing === "fts" ? "重建中…" : "一键重建FTS索引"}
            </Button>
            <Button size="sm" variant="outline" disabled={!projectPath || healing !== null} onClick={() => void heal("compaction")}>
              {healing === "compaction" ? "压缩中…" : "向量压缩"}
            </Button>
            <Button size="sm" variant="outline" disabled={!projectPath || healing !== null} onClick={() => void heal("reconcile")}>
              {healing === "reconcile" ? "对账中…" : "向量对账"}
            </Button>
          </div>
        ) : null}
        {healNote ? <p className="text-xs text-muted-foreground">{healNote}</p> : null}
        {projectPath ? <CapabilityReplayDrawer /> : null}
      </div>
    </div>
  )
}
