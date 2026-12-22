/**
 * creative-hub-view.tsx — 创作中枢视图（只读诊断＋下一步建议，不写盘）。
 *
 * 职责：
 *   - 绑定小说状态（project-meta；缺失时诚实显示未初始化空态）；
 *   - 展示整链诊断结论（verdict＋findings 列表，只读）；
 *   - 展示门控快照（blocked/blockingGate，只读）与纯函数派生的下一步建议；
 *   - 零数据时诚实空态（不虚构进度、不写盘、不修复）。
 *
 * 数据源（全部经 `@/lib/novel` barrel，不 deep import 内部模块）：
 *   - inspectNovelProjectMeta(projectPath)（missing = 未初始化；corrupt = 文件损坏，不提供一键补全）；
 *   - runProjectDoctor(projectPath)（verdict healthy/degraded/critical＋findings）；
 *   - buildDashboardEvidenceSnapshot(ledger)（blocked/blockingGate），账本经
 *     loadRunEventLedgerStore(createFsRunEventLedgerStoreDeps(), projectPath) 装载。
 *
 * 装载：串行一次（meta → doctor → ledger → snapshot），无轮询。
 * 中文 UI 直书（与 diagnostics-center 同款约定，零新增 i18n 键）。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { createDefaultNovelProjectMeta, inspectNovelProjectMeta, saveNovelProjectMeta, type NovelProjectMeta, type NovelProjectMetaState } from "@/lib/novel/control-plane"
import { buildDashboardEvidenceSnapshot, runProjectDoctor, type DoctorReport } from "@/lib/novel/governance"
import type { EvidenceSnapshot } from "@/lib/novel/memory"
import { createFsRunEventLedgerStoreDeps, loadRunEventLedgerStore } from "@/lib/novel/pipeline"
import { cn, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import {
  resolveBindingActionTarget,
  resolveBlockingGateActionTarget,
  resolveDiagnosisActionTarget,
  resolveFindingActionTarget,
  resolveNextStepActionTarget,
} from "./creative-hub-actions"
import { ReportCallout, ReportPage, ReportSection, reportToneClass, type ReportTone } from "./report-page"
import { CreativeHubVisualCockpit } from "./governance-visual-widgets"

export interface CreativeHubViewProps {
  readonly projectPath: string
}

/** 项目绑定元数据（barrel 导出；null=未初始化）。 */
type NovelMeta = NovelProjectMeta | null
type DoctorVerdict = DoctorReport["verdict"]
type BlockingGate = EvidenceSnapshot["blockingGate"]

/** 下一步建议项（纯函数产出；每条注明依据）。 */
export interface CreativeNextItem {
  readonly text: string
  readonly reason: string
  /** 测试锁定的原文，只给读屏，不作为第一眼。 */
  readonly code?: string
}

/**
 * 门中文名（本视图刻意展示变体：一致性门/反 AI 味门/质量门，spec 锁定；
 * 键空间与 audit-taxonomy GateKey 一致，未知键回退原文。MINOR-5 定案）。
 */
const GATE_LABEL_KEYS: Record<string, string> = {
  consistency: "components.novelC.creativeHubView.gateConsistency",
  anti_ai: "components.novelC.creativeHubView.gateAntiAi",
  quality: "components.novelC.creativeHubView.gateQuality",
}

function formatGateLabel(gate: string, translate: (key: string) => string = (k) => i18n.t(k)): string {
  const key = GATE_LABEL_KEYS[gate]
  return key ? translate(key) : gate
}

const VERDICT_LABEL_KEYS: Record<DoctorVerdict, string> = {
  healthy: "components.novelC.creativeHubView.verdictHealthy",
  degraded: "components.novelC.creativeHubView.verdictDegraded",
  critical: "components.novelC.creativeHubView.verdictCritical",
}

function verdictTone(verdict: DoctorVerdict): ReportTone {
  if (verdict === "critical") return "error"
  if (verdict === "degraded") return "warn"
  return "ok"
}

function findingTone(severity: string): ReportTone {
  return severity === "error" ? "error" : "warn"
}

/** 给写作者看的短句 key 映射。诊断原文仍留在页面里，但不作为第一眼的句子。 */
const FINDING_PLAIN_KEYS: Record<string, { readonly titleKey: string; readonly bodyKey: string }> = {
  "status-json": {
    titleKey: "components.novelC.creativeHubView.findingStatusJsonTitle",
    bodyKey: "components.novelC.creativeHubView.findingStatusJsonBody",
  },
  "canon-dual-write": {
    titleKey: "components.novelC.creativeHubView.findingCanonDualWriteTitle",
    bodyKey: "components.novelC.creativeHubView.findingCanonDualWriteBody",
  },
  "fts-index": {
    titleKey: "components.novelC.creativeHubView.findingFtsIndexTitle",
    bodyKey: "components.novelC.creativeHubView.findingFtsIndexBody",
  },
  "chapter-backups": {
    titleKey: "components.novelC.creativeHubView.findingChapterBackupsTitle",
    bodyKey: "components.novelC.creativeHubView.findingChapterBackupsBody",
  },
  "budget-ledger": {
    titleKey: "components.novelC.creativeHubView.findingBudgetLedgerTitle",
    bodyKey: "components.novelC.creativeHubView.findingBudgetLedgerBody",
  },
  "volume-arc": {
    titleKey: "components.novelC.creativeHubView.findingVolumeArcTitle",
    bodyKey: "components.novelC.creativeHubView.findingVolumeArcBody",
  },
  "fanfic-merge-pending": {
    titleKey: "components.novelC.creativeHubView.findingFanficMergeTitle",
    bodyKey: "components.novelC.creativeHubView.findingFanficMergeBody",
  },
  "translation-drafts": {
    titleKey: "components.novelC.creativeHubView.findingTranslationDraftsTitle",
    bodyKey: "components.novelC.creativeHubView.findingTranslationDraftsBody",
  },
  "play-graph": {
    titleKey: "components.novelC.creativeHubView.findingPlayGraphTitle",
    bodyKey: "components.novelC.creativeHubView.findingPlayGraphBody",
  },
}

function buildFindingPlainLabels(
  translate: (key: string) => string,
): Record<string, { readonly title: string; readonly body: string }> {
  const out: Record<string, { readonly title: string; readonly body: string }> = {}
  for (const [id, keys] of Object.entries(FINDING_PLAIN_KEYS)) {
    out[id] = { title: translate(keys.titleKey), body: translate(keys.bodyKey) }
  }
  return out
}

/**
 * 下一步建议纯函数（零 IO，确定性同输入同输出）。
 * 优先级：blockingGate 存在 → 先修该门；verdict critical → 先恢复健康；
 * meta null → 先初始化项目（metaCorrupt 时改为先修复资料文件）；否则继续当前任务。
 */
export function deriveCreativeNext(input: {
  readonly meta: NovelMeta
  readonly verdict: DoctorVerdict
  readonly blockingGate: BlockingGate
  /** project-meta.json 存在但读不出；缺省 false。 */
  readonly metaCorrupt?: boolean
}): readonly CreativeNextItem[] {
  const items: CreativeNextItem[] = []
  if (input.blockingGate !== null) {
    const label = formatGateLabel(input.blockingGate)
    items.push({
      text: i18n.t("components.novelC.creativeHubView.nextFixBlockingGate", { gate: label }),
      reason: i18n.t("components.novelC.creativeHubView.reasonBlockingGate"),
      code: `blockingGate=${input.blockingGate}`,
    })
  }
  if (input.verdict === "critical") {
    items.push({
      text: i18n.t("components.novelC.creativeHubView.nextRecoverHealth"),
      reason: i18n.t("components.novelC.creativeHubView.reasonCriticalVerdict"),
      code: "verdict=critical",
    })
  }
  if (input.meta === null && input.metaCorrupt === true) {
    items.push({
      text: i18n.t("components.novelC.creativeHubView.nextCheckCorruptMeta"),
      reason: i18n.t("components.novelC.creativeHubView.reasonCorruptMeta"),
      code: "meta=corrupt",
    })
  } else if (input.meta === null) {
    items.push({
      text: i18n.t("components.novelC.creativeHubView.nextFillMeta"),
      reason: i18n.t("components.novelC.creativeHubView.reasonMissingMeta"),
      code: "meta=null",
    })
  }
  if (items.length === 0) {
    const tail =
      input.meta !== null && input.meta.currentChapter > 0
        ? i18n.t("components.novelC.creativeHubView.nextContinueChapter", { chapter: input.meta.currentChapter })
        : i18n.t("components.novelC.creativeHubView.nextContinueTask")
    items.push({ text: tail, reason: i18n.t("components.novelC.creativeHubView.reasonReady") })
  }
  return items
}

function CreativeFindingsSection({
  problems,
  okCount,
  totalFindings,
  findingPlainLabels,
  onSelectView,
}: {
  readonly problems: DoctorReport["findings"]
  readonly okCount: number
  readonly totalFindings: number
  readonly findingPlainLabels: Record<string, { readonly title: string; readonly body: string }>
  readonly onSelectView: (view: ReturnType<typeof resolveFindingActionTarget>["view"]) => void
}) {
  const { t } = useTranslation()
  return (
    <ReportSection title={t("components.novelC.creativeHubView.sectionNeedsAction")}>
      {problems.length === 0 ? (
        <p className="text-muted-foreground">{t("components.novelC.creativeHubView.noImmediateFindings")}</p>
      ) : (
        <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
          {problems.map((finding) => {
            const findingAction = resolveFindingActionTarget(finding.id)
            return (
              <li
                key={finding.id}
                className={cn(
                  "flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2",
                  reportToneClass(findingTone(finding.severity)),
                )}
              >
                <div className="min-w-0 flex-1">
                  {(() => {
                    const resolvedName = finding.nameKey ? t(finding.nameKey) : finding.name
                    const resolvedMessage = finding.messageKey
                      ? t(finding.messageKey, finding.messageParams)
                      : finding.message
                    return (
                      <>
                        <span className="font-medium">{findingPlainLabels[finding.id]?.title ?? resolvedName}</span>
                        <span className="sr-only">{resolvedName} ({finding.severity})</span>
                        <span className="mt-0.5 block">{findingPlainLabels[finding.id]?.body ?? resolvedMessage}</span>
                        <span className="sr-only">{resolvedMessage}</span>
                      </>
                    )
                  })()}
                </div>
                <button
                  type="button"
                  data-testid={`creative-finding-action-${finding.id}`}
                  onClick={() => onSelectView(findingAction.view)}
                  className="shrink-0 rounded-md border bg-background/80 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {findingAction.label}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {okCount > 0 ? (
        <p className="text-xs text-muted-foreground">{t("components.novelC.creativeHubView.okCollapsed", { count: okCount })}</p>
      ) : totalFindings === 0 ? (
        <p className="text-muted-foreground">{t("components.novelC.creativeHubView.noFindingsYet")}</p>
      ) : null}
    </ReportSection>
  )
}

export function CreativeHubView({ projectPath }: CreativeHubViewProps) {
  const { t } = useTranslation()
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [meta, setMeta] = useState<NovelMeta | undefined>(undefined)
  const [report, setReport] = useState<DoctorReport | null>(null)
  const [snapshot, setSnapshot] = useState<EvidenceSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [fillingMeta, setFillingMeta] = useState(false)
  const [fillError, setFillError] = useState<string | null>(null)
  const [metaCorrupt, setMetaCorrupt] = useState(false)
  const findingPlainLabels = useMemo(() => buildFindingPlainLabels(t), [t])

  const applyMetaState = (state: NovelProjectMetaState) => {
    setMeta(state.status === "ok" ? state.meta : null)
    setMetaCorrupt(state.status === "corrupt")
  }

  // 批次三·13：元数据缺失时一键补默认值（书名取文件夹名），写完重读；只写 .novel/project-meta.json。
  // 写入前再查一次：文件已存在（损坏或别处刚建好）就不覆盖，只刷新显示。
  const fillMeta = async () => {
    setFillingMeta(true)
    setFillError(null)
    try {
      const before = await inspectNovelProjectMeta(projectPath)
      if (before.status !== "missing") {
        applyMetaState(before)
        if (before.status === "corrupt") setFillError(t("components.novelC.creativeHubView.fillMetaCorruptError"))
        return
      }
      const folder = projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || t("components.novelC.creativeHubView.untitledWork")
      await saveNovelProjectMeta(projectPath, createDefaultNovelProjectMeta(folder))
      applyMetaState(await inspectNovelProjectMeta(projectPath))
    } catch (err) {
      setFillError(toErrorMessage(err))
    } finally {
      setFillingMeta(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    if (!projectPath) {
      setLoadError(t("components.novelC.creativeHubView.emptyProjectPathError"))
      return
    }
    setLoadError(null)
    void (async () => {
      try {
        // 串行一次装载（只读，不写盘；无需轮询）。
        const loadedMeta = await inspectNovelProjectMeta(projectPath)
        const loadedReport = await runProjectDoctor(projectPath)
        const ledger = await loadRunEventLedgerStore(createFsRunEventLedgerStoreDeps(), projectPath)
        const loadedSnapshot = buildDashboardEvidenceSnapshot(ledger)
        if (cancelled) return
        applyMetaState(loadedMeta)
        setReport(loadedReport)
        setSnapshot(loadedSnapshot)
      } catch (err) {
        if (cancelled) return
        setLoadError(toErrorMessage(err))
      }
    })()
    return () => { cancelled = true }
  }, [projectPath, t])

  const ready = meta !== undefined && report !== null && snapshot !== null
  const next: readonly CreativeNextItem[] = ready && report !== null && snapshot !== null
    ? deriveCreativeNext({ meta, metaCorrupt, verdict: report.verdict, blockingGate: snapshot.blockingGate })
    : []
  const hasGateEvents = snapshot !== null && snapshot.cards.some((card) => card.hasEvent)
  const isZeroData = ready && meta === null && !metaCorrupt && !hasGateEvents
  const problems = report === null ? [] : report.findings.filter((finding) => finding.severity === "error" || finding.severity === "warn")
  const okCount = report === null ? 0 : report.findings.length - problems.length

  return (
    <ReportPage
      testId="creative-hub-view"
      title={t("components.novelC.creativeHubView.pageTitle")}
      description={t("components.novelC.creativeHubView.pageDescription")}
    >
      {loadError !== null ? (
        <ReportCallout testId="creative-load-error" tone="error">
          {t("components.novelC.creativeHubView.loadFailed", { error: loadError })}
        </ReportCallout>
      ) : !ready || report === null || snapshot === null ? (
        <p className="text-sm text-muted-foreground">{t("components.novelC.creativeHubView.loading")}</p>
      ) : (
        <>
          <ReportSection title={t("components.novelC.creativeHubView.sectionNextStep")}>
            <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
              {next.map((item, index) => {
                const action = resolveNextStepActionTarget(item.code)
                return (
                  <li
                    key={`${item.code ?? item.text.slice(0, 32)}-${index}`}
                    data-testid="creative-next"
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2",
                      index === 0 ? "border-border bg-card" : "border-transparent",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <span className={cn("block", index === 0 ? "text-base font-medium" : "text-sm")}>
                        {item.text}
                      </span>
                      <span className="block text-sm text-muted-foreground">
                        ——{item.reason}
                        {item.code ? <span className="sr-only">{item.code}</span> : null}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid={`creative-next-action-${index}`}
                      onClick={() => setActiveView(action.view)}
                      className="shrink-0 rounded-md border px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {action.label}
                    </button>
                  </li>
                )
              })}
            </ul>
          </ReportSection>
          {isZeroData ? (
            <ReportCallout testId="creative-empty" tone="neutral">
              {t("components.novelC.creativeHubView.emptyDataNotice")}
            </ReportCallout>
          ) : null}
          <CreativeHubVisualCockpit
            report={report}
            snapshot={snapshot}
            findingPlainLabels={findingPlainLabels}
            onOpenView={setActiveView}
            resolveFindingView={resolveFindingActionTarget}
            resolveGateView={resolveBlockingGateActionTarget}
          />
          <div className="grid gap-3 md:grid-cols-2">
            <ReportSection testId="creative-diagnosis" title={t("components.novelC.creativeHubView.sectionDiagnosis")}>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <p className={cn("rounded-md border px-3 py-2 text-base font-medium", reportToneClass(verdictTone(report.verdict)))}>
                  {t(VERDICT_LABEL_KEYS[report.verdict])}
                  <span className="sr-only">（{report.verdict}）</span>
                </p>
                <p className={cn("rounded-md border px-3 py-2", reportToneClass(snapshot.blocked ? "error" : "ok"))}>
                  {snapshot.blocked && snapshot.blockingGate !== null
                    ? t("components.novelC.creativeHubView.gateBlocked", { gate: formatGateLabel(snapshot.blockingGate, t) })
                    : t("components.novelC.creativeHubView.gateUnblocked")}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {(() => {
                  const diagnosisAction = resolveDiagnosisActionTarget(report.verdict)
                  const gateAction = resolveBlockingGateActionTarget(snapshot.blocked ? snapshot.blockingGate : null)
                  return (
                    <>
                      <button
                        type="button"
                        data-testid="creative-diagnosis-action"
                        onClick={() => setActiveView(diagnosisAction.view)}
                        className="rounded-md border px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {diagnosisAction.label}
                      </button>
                      <button
                        type="button"
                        data-testid="creative-gate-action"
                        onClick={() => setActiveView(gateAction.view)}
                        className="rounded-md border px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {gateAction.label}
                      </button>
                    </>
                  )
                })()}
              </div>
            </ReportSection>
            <ReportSection testId="creative-binding" title={t("components.novelC.creativeHubView.sectionNovelStatus")}>
              {(() => {
                const bindingAction = resolveBindingActionTarget(meta !== null, metaCorrupt)
                const bindingJumpButton = (
                  <button
                    type="button"
                    data-testid="creative-binding-action"
                    onClick={() => setActiveView(bindingAction.view)}
                    className="rounded-md border px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {bindingAction.label}
                  </button>
                )
                if (meta !== null) {
                  return (
                    <div className="space-y-2">
                      <dl className="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-1">
                        <dt className="text-muted-foreground">{t("components.novelC.creativeHubView.fieldTitle")}</dt>
                        <dd>{meta.title}</dd>
                        <dt className="text-muted-foreground">{t("components.novelC.creativeHubView.fieldGenre")}</dt>
                        <dd>{meta.genre === "" ? t("components.novelC.creativeHubView.genreEmpty") : meta.genre}</dd>
                        <dt className="text-muted-foreground">{t("components.novelC.creativeHubView.fieldProgress")}</dt>
                        <dd>{t("components.novelC.creativeHubView.progressValue", { current: meta.currentChapter, total: meta.totalChapters, words: meta.totalWords })}</dd>
                      </dl>
                      <div>{bindingJumpButton}</div>
                    </div>
                  )
                }
                if (metaCorrupt) {
                  return (
                    <div className="space-y-2" data-testid="creative-meta-corrupt">
                      <ReportCallout tone="warn">{t("components.novelC.creativeHubView.metaCorruptNotice")}</ReportCallout>
                      <div>{bindingJumpButton}</div>
                      {fillError ? <p className="text-sm text-destructive">{fillError}</p> : null}
                    </div>
                  )
                }
                return (
                  <div className="space-y-2">
                    <ReportCallout tone="warn">{t("components.novelC.creativeHubView.metaMissingNotice")}</ReportCallout>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="creative-fill-meta"
                        disabled={fillingMeta}
                        onClick={() => void fillMeta()}
                        className="rounded-md border px-3 py-1 text-sm hover:bg-accent disabled:opacity-50"
                      >
                        {fillingMeta ? t("components.novelC.creativeHubView.writingMeta") : t("components.novelC.creativeHubView.fillMetaButton")}
                      </button>
                      {bindingJumpButton}
                    </div>
                    {fillError ? <p className="text-sm text-destructive">{t("components.novelC.creativeHubView.fillMetaFailed", { error: fillError })}</p> : null}
                  </div>
                )
              })()}
            </ReportSection>
          </div>
          <CreativeFindingsSection
            problems={problems}
            okCount={okCount}
            totalFindings={report.findings.length}
            findingPlainLabels={findingPlainLabels}
            onSelectView={setActiveView}
          />
        </>
      )}
    </ReportPage>
  )
}
