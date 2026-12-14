/**
 * followup-center-view.tsx — 导演跟进中心视图（返修任务＋阻塞队列）。
 *
 * 数据源（只读派生＋本地 store，零写账本）：
 *   - 返修任务：@/stores/review-store 的 useReviewStore（items / novelReviewEntries）。
 *     单条完成/忽略走 resolveItem / dismissItem / dismissNovelReviewEntry；
 *     一键完成走原子动作 resolveAllPending（跳过矛盾项）。清空已解决通过 clearResolvedAll 原子清理已解决条目，保留未解决项；
 *     回到正文：先查章并确认文件可读再切换视图，并校验项目路径与挂载/序号新鲜度，
 *     对得上原句才高亮，对不上只打开章并说明；
 *   - 阻塞队列：运行事件账本经 buildBlockingQueue 派生，门阻塞横幅经
 *     buildDashboardEvidenceSnapshot 派生；
 *   - 闭环指标与重试差分：run-events 账本经 buildCorrectionLoopStats 与
 *     diffLatestGateRetries 只读派生，空账本/无 fail 或无重试对时不渲染冗余区块；
 *   - 账本装载：props.ledger 显式注入优先，否则经 loadRunEventLedgerStore 只读加载，
 *     输入变化时重置失败/加载/提示状态并用取消标志＋项目路径守卫异步竞态。
 *
 * 纪律：仅经 `@/lib/novel/<domain>` 领域窄入口导入 novel 能力（T18 窄接口门禁），不 deep import 内部文件。
 *
 * @license MIT © Niko Buddy
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { CheckCircle2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { readFile } from "@/commands/fs"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { findReviewRewriteAnchors } from "@/lib/review-rewrite-plan"
import { logger, toErrorMessage } from "@/lib/utils"
import { ReportCallout, ReportPage, ReportSection } from "./report-page"
import { FollowupVisualSummary } from "./governance-visual-widgets"
import { findChapterFileByNumber } from "@/lib/novel/chapter"
import { buildBlockingQueue, type BlockingQueueItem } from "@/lib/novel/director"
import {
  buildDashboardEvidenceSnapshot,
  diffLatestGateRetries,
  type GateRetryDiff,
} from "@/lib/novel/governance"
import type { EvidenceSnapshot } from "@/lib/novel/memory"
import {
  buildCorrectionLoopStats,
  createFsRunEventLedgerStoreDeps,
  createRunEventLedger,
  loadRunEventLedgerStore,
  type CorrectionLoopStats,
  type RunEventLedger,
  type RunEventLedgerStoreDeps,
} from "@/lib/novel/pipeline"
import { useReviewStore, type NovelReviewEntry, type ReviewItem } from "@/stores/review-store"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import {
  executeReviewItemAction,
  hasPrefixedSideEffectAction,
  isPrefixedReviewAction,
} from "@/components/review/review-view-helpers"

export interface FollowupCenterViewProps {
  readonly projectPath: string
  /** 显式注入账本（测试/预览；优先于磁盘装载）。 */
  readonly ledger?: RunEventLedger | null
  /** deps 注入（jsdom 测试；缺省生产 deps）。 */
  readonly deps?: RunEventLedgerStoreDeps
}

type TranslateFn = ReturnType<typeof useTranslation>["t"]
type FollowupTargetView = WikiState["activeView"]

interface GatePlainSpec {
  readonly shortLabel: string
  readonly title: string
  readonly stepLabel: string
  readonly hint: string
  readonly actionView: FollowupTargetView
  readonly actionLabel: string
}

interface GateSpecRegistry {
  readonly byGate: ReadonlyMap<string, GatePlainSpec>
  readonly fallback: GatePlainSpec
}

function buildReviewTypeLabels(t: TranslateFn): Readonly<Record<ReviewItem["type"], string>> {
  return Object.assign(Object.create(null) as Record<ReviewItem["type"], string>, {
    contradiction: t("followupCenter.reviewTypes.contradiction"),
    duplicate: t("followupCenter.reviewTypes.duplicate"),
    "missing-page": t("followupCenter.reviewTypes.missingPage"),
    confirm: t("followupCenter.reviewTypes.confirm"),
    suggestion: t("followupCenter.reviewTypes.suggestion"),
  })
}

function resolveReviewTypeLabel(
  typeLabels: Readonly<Record<ReviewItem["type"], string>>,
  type: ReviewItem["type"],
): string {
  return Object.prototype.hasOwnProperty.call(typeLabels, type) ? typeLabels[type] : String(type)
}

function buildGateSpecRegistry(t: TranslateFn): GateSpecRegistry {
  return {
    byGate: new Map<string, GatePlainSpec>([
      [
        "consistency",
        {
          shortLabel: t("followupCenter.gates.consistency.shortLabel"),
          title: t("followupCenter.gates.consistency.title"),
          stepLabel: t("followupCenter.gates.consistency.stepLabel"),
          hint: t("followupCenter.gates.consistency.hint"),
          actionView: "reviewCenter",
          actionLabel: t("followupCenter.gates.consistency.actionLabel"),
        },
      ],
      [
        "anti_ai",
        {
          shortLabel: t("followupCenter.gates.antiAi.shortLabel"),
          title: t("followupCenter.gates.antiAi.title"),
          stepLabel: t("followupCenter.gates.antiAi.stepLabel"),
          hint: t("followupCenter.gates.antiAi.hint"),
          actionView: "antiAiRules",
          actionLabel: t("followupCenter.gates.antiAi.actionLabel"),
        },
      ],
      [
        "quality",
        {
          shortLabel: t("followupCenter.gates.quality.shortLabel"),
          title: t("followupCenter.gates.quality.title"),
          stepLabel: t("followupCenter.gates.quality.stepLabel"),
          hint: t("followupCenter.gates.quality.hint"),
          actionView: "reviewCenter",
          actionLabel: t("followupCenter.gates.quality.actionLabel"),
        },
      ],
    ]),
    fallback: {
      shortLabel: t("followupCenter.gates.fallback.shortLabel"),
      title: t("followupCenter.gates.fallback.title"),
      stepLabel: t("followupCenter.gates.fallback.stepLabel"),
      hint: t("followupCenter.gates.fallback.hint"),
      actionView: "reviewCenter",
      actionLabel: t("followupCenter.gates.fallback.actionLabel"),
    },
  }
}

function resolveGatePlain(registry: GateSpecRegistry, gate: string): GatePlainSpec {
  return registry.byGate.get(gate) ?? registry.fallback
}

function buildGateStatusMap(t: TranslateFn): ReadonlyMap<string, string> {
  return new Map<string, string>([
    ["pass", t("followupCenter.gateStatus.pass")],
    ["fail", t("followupCenter.gateStatus.fail")],
    ["skipped", t("followupCenter.gateStatus.skipped")],
  ])
}

function formatGateStatusPlain(statusMap: ReadonlyMap<string, string>, status: string | null): string {
  return status === null ? "—" : (statusMap.get(status) ?? status)
}

function deriveLedgerMetrics(ledger: RunEventLedger | null): {
  readonly loopStats: CorrectionLoopStats | null
  readonly retryDiffs: readonly GateRetryDiff[]
} {
  if (ledger === null) return { loopStats: null, retryDiffs: [] }
  const loopStats = buildCorrectionLoopStats(ledger)
  const retryDiffs = loopStats.gates
    .map((stat) => diffLatestGateRetries(ledger, stat.gate))
    .filter((diff): diff is GateRetryDiff => diff !== null)
  return { loopStats, retryDiffs }
}

function formatRate(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 100)}%`
}

function formatSignedDelta(delta: number): string {
  const rounded = Math.round(delta * 100) / 100
  return rounded > 0 ? `+${rounded}` : `${rounded}`
}

function formatOptionalText(value: string | null): string {
  return value ?? "—"
}

/** 校验当前全局激活项目是否已偏离发起异步操作时的项目上下文。 */
function isProjectContextStale(expectedProjectPath: string, initialStoreProjectPath: string | null): boolean {
  const currentStoreProjectPath = useWikiStore.getState().project?.path ?? null
  if (initialStoreProjectPath !== null) {
    return currentStoreProjectPath !== expectedProjectPath
  }
  return currentStoreProjectPath !== null && currentStoreProjectPath !== expectedProjectPath
}

function useFollowupLedger(
  projectPath: string,
  ledger: RunEventLedger | null | undefined,
  deps: RunEventLedgerStoreDeps | undefined,
  onReset: () => void,
) {
  const [loaded, setLoaded] = useState<RunEventLedger | null>(ledger ?? null)
  const [loadedDeps, setLoadedDeps] = useState(ledger !== undefined)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
    onReset()

    if (ledger !== undefined && ledger !== null) {
      setLoaded(ledger)
      setLoadedDeps(true)
      return
    }
    if (ledger !== undefined || projectPath === "") {
      // 显式 null 或无激活项目：跳过磁盘装载（诚实未评估）
      setLoaded(null)
      setLoadedDeps(true)
      return
    }

    let cancelled = false
    const activeProjectPath = projectPath
    const initialStoreProjectPath = useWikiStore.getState().project?.path ?? null
    setLoaded(null)
    setLoadedDeps(false)

    void (async () => {
      try {
        const file = await loadRunEventLedgerStore(deps ?? createFsRunEventLedgerStoreDeps(), activeProjectPath)
        if (cancelled || isProjectContextStale(activeProjectPath, initialStoreProjectPath)) return
        setLoaded(file)
      } catch (err) {
        logger.warn("followup-center-view", "loadRunEventLedgerStore failed", {
          projectPath: activeProjectPath,
          error: toErrorMessage(err),
        })
        if (!cancelled && !isProjectContextStale(activeProjectPath, initialStoreProjectPath)) {
          setFailed(true)
          setLoaded(null)
        }
      } finally {
        if (!cancelled && !isProjectContextStale(activeProjectPath, initialStoreProjectPath)) {
          setLoadedDeps(true)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [projectPath, ledger, deps, onReset])

  return { loaded, loadedDeps, failed }
}

function useOpenChapterEntry(projectPath: string, t: TranslateFn) {
  const [openNote, setOpenNote] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  const openSeqRef = useRef(0)
  projectPathRef.current = projectPath

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const resetOpenState = useCallback(() => {
    openSeqRef.current += 1
    setOpenNote(null)
  }, [])

  const isOpenStale = useCallback(
    (seq: number, startProjectPath: string, initialStoreProjectPath: string | null): boolean =>
      !mountedRef.current ||
      openSeqRef.current !== seq ||
      projectPathRef.current !== startProjectPath ||
      isProjectContextStale(startProjectPath, initialStoreProjectPath),
    [],
  )

  const openEntryInChapter = useCallback(
    async (entry: NovelReviewEntry): Promise<void> => {
      const startProjectPath = projectPathRef.current
      if (startProjectPath === "") {
        setOpenNote(t("followupCenter.openNote.noProject"))
        return
      }
      const seq = ++openSeqRef.current
      const initialStoreProjectPath = useWikiStore.getState().project?.path ?? null
      try {
        const path = await findChapterFileByNumber(startProjectPath, entry.chapterNumber)
        if (isOpenStale(seq, startProjectPath, initialStoreProjectPath)) return
        if (!path) {
          setOpenNote(t("followupCenter.openNote.chapterNotFound"))
          return
        }
        const markdown = await readFile(path)
        if (isOpenStale(seq, startProjectPath, initialStoreProjectPath)) return
        const anchor = findReviewRewriteAnchors(
          markdown,
          entry.results.map((result) => result.evidence),
        )[0]
        const wiki = useWikiStore.getState()
        wiki.setSelectedFile(path)
        if (!anchor) {
          wiki.setPendingEditorHighlight(null)
          setOpenNote(t("followupCenter.openNote.noMatchingAnchor"))
          wiki.setActiveView("wiki")
          return
        }
        wiki.setPendingEditorHighlight({
          path,
          text: anchor.selection.text,
          nonce: Date.now(),
        })
        setOpenNote(null)
        wiki.setActiveView("wiki")
      } catch (err) {
        logger.warn("followup-center-view", "openEntryInChapter failed", {
          projectPath: startProjectPath,
          chapterNumber: entry.chapterNumber,
          error: toErrorMessage(err),
        })
        if (isOpenStale(seq, startProjectPath, initialStoreProjectPath)) return
        setOpenNote(t("followupCenter.openNote.chapterReadFailed"))
      }
    },
    [isOpenStale, t],
  )

  return { openNote, resetOpenState, openEntryInChapter }
}

function FollowupLoopStatsBlock({
  loopStats,
  gateSpecs,
  t,
}: {
  readonly loopStats: CorrectionLoopStats
  readonly gateSpecs: GateSpecRegistry
  readonly t: TranslateFn
}) {
  return (
    <div data-testid="followup-loop-stats">
      <h3 className="mb-1 text-xs font-semibold text-foreground">
        {t("followupCenter.telemetry.loopHeading", {
          closureRate: formatRate(loopStats.totals.closureRate),
          fpRate: formatRate(loopStats.totals.fpRate),
        })}
      </h3>
      <p className="mb-2 text-xs text-muted-foreground" data-testid="followup-loop-totals">
        {t("followupCenter.telemetry.loopTotals", {
          failRuns: loopStats.totals.failRuns,
          corrections: loopStats.totals.corrections,
          falsePositives: loopStats.totals.falsePositives,
          openFailRuns: loopStats.totals.openFailRuns,
        })}
      </p>
      <ul className="grid gap-1.5 sm:grid-cols-3">
        {loopStats.gates.map((stat) => (
          <li
            key={stat.gate}
            data-testid={`followup-loop-gate-${stat.gate}`}
            className="rounded-md border border-border/80 bg-background/70 px-3 py-2 text-xs"
          >
            <div className="font-medium text-foreground">{resolveGatePlain(gateSpecs, stat.gate).title}</div>
            <div className="text-muted-foreground">
              {t("followupCenter.telemetry.gateRates", {
                closureRate: formatRate(stat.closureRate),
                fpRate: formatRate(stat.fpRate),
              })}
            </div>
            <div className="text-muted-foreground">
              {t("followupCenter.telemetry.gateCounts", {
                failRuns: stat.failRuns,
                corrections: stat.corrections,
                falsePositives: stat.falsePositives,
                openFailRuns: stat.openFailRuns,
              })}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

function FollowupRetryDiffsBlock({
  retryDiffs,
  gateSpecs,
  statusMap,
  t,
}: {
  readonly retryDiffs: readonly GateRetryDiff[]
  readonly gateSpecs: GateSpecRegistry
  readonly statusMap: ReadonlyMap<string, string>
  readonly t: TranslateFn
}) {
  return (
    <div data-testid="followup-retry-diffs">
      <h3 className="mb-1 text-xs font-semibold text-foreground">
        {t("followupCenter.telemetry.retryHeading", { count: retryDiffs.length })}
      </h3>
      <ul className="space-y-1.5">
        {retryDiffs.map((diff) => {
          const beforeStatus = formatGateStatusPlain(statusMap, diff.before.status)
          const afterStatus = formatGateStatusPlain(statusMap, diff.after.status)
          return (
            <li
              key={diff.gate}
              data-testid={`followup-retry-diff-${diff.gate}`}
              className="flex flex-wrap items-center gap-2 rounded-md border border-border/80 bg-background/70 px-3 py-2 text-xs"
            >
              <span className="font-medium text-foreground">{resolveGatePlain(gateSpecs, diff.gate).title}</span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                {diff.verdictChanged
                  ? t("followupCenter.telemetry.verdictChanged", { before: beforeStatus, after: afterStatus })
                  : t("followupCenter.telemetry.verdictUnchanged", { before: beforeStatus, after: afterStatus })}
              </span>
              {diff.scoreDelta !== null ? (
                <span className="tabular-nums">
                  {t("followupCenter.telemetry.scoreDelta", {
                    before: diff.before.score,
                    after: diff.after.score,
                    delta: formatSignedDelta(diff.scoreDelta),
                  })}
                </span>
              ) : null}
              <span className="tabular-nums text-muted-foreground">
                {t("followupCenter.telemetry.evidenceDelta", {
                  before: diff.before.evidenceCount,
                  after: diff.after.evidenceCount,
                  delta: formatSignedDelta(diff.evidenceDelta),
                })}
              </span>
              <span className="text-muted-foreground">
                {diff.modelSwapped
                  ? t("followupCenter.telemetry.modelSwapped", {
                      before: formatOptionalText(diff.before.modelId),
                      after: formatOptionalText(diff.after.modelId),
                    })
                  : t("followupCenter.telemetry.modelSame", {
                      model: formatOptionalText(diff.after.modelId),
                    })}
              </span>
              {diff.before.replayId || diff.after.replayId ? (
                <span className="ml-auto text-muted-foreground">
                  {t("followupCenter.telemetry.replayChain", {
                    before: formatOptionalText(diff.before.replayId),
                    after: formatOptionalText(diff.after.replayId),
                  })}
                </span>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function FollowupLedgerTelemetrySection({
  loopStats,
  retryDiffs,
  gateSpecs,
  statusMap,
  t,
}: ReturnType<typeof deriveLedgerMetrics> & {
  readonly gateSpecs: GateSpecRegistry
  readonly statusMap: ReadonlyMap<string, string>
  readonly t: TranslateFn
}) {
  const hasLoopStats = loopStats !== null && loopStats.totals.failRuns > 0
  const hasRetryDiffs = retryDiffs.length > 0
  if (!hasLoopStats && !hasRetryDiffs) return null

  return (
    <details
      data-testid="followup-advanced-telemetry"
      className="rounded-lg border border-border/75 bg-muted/20 px-4 py-3 text-xs"
    >
      <summary className="cursor-pointer select-none font-medium text-muted-foreground transition-colors hover:text-foreground">
        {t("followupCenter.telemetry.summary")}
      </summary>
      <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
        <p className="text-xs leading-5 text-muted-foreground">{t("followupCenter.telemetry.description")}</p>
        {hasLoopStats ? <FollowupLoopStatsBlock loopStats={loopStats} gateSpecs={gateSpecs} t={t} /> : null}
        {hasRetryDiffs ? (
          <FollowupRetryDiffsBlock retryDiffs={retryDiffs} gateSpecs={gateSpecs} statusMap={statusMap} t={t} />
        ) : null}
      </div>
    </details>
  )
}

function FollowupNextStepSection({
  blockedGate,
  isEmpty,
  pendingCount,
  gateSpecs,
  t,
  onNavigate,
}: {
  readonly blockedGate: string | null
  readonly isEmpty: boolean
  readonly pendingCount: number
  readonly gateSpecs: GateSpecRegistry
  readonly t: TranslateFn
  readonly onNavigate: (view: FollowupTargetView) => void
}) {
  const blockedGatePlain = blockedGate ? resolveGatePlain(gateSpecs, blockedGate) : null
  return (
    <ReportSection title={t("followupCenter.nextStep.sectionTitle")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-base font-medium text-foreground">
            {blockedGatePlain !== null
              ? t("followupCenter.nextStep.blockedPrompt", { gate: blockedGatePlain.title })
              : isEmpty
                ? t("followupCenter.nextStep.emptyPrompt")
                : t("followupCenter.nextStep.pendingPrompt", { count: pendingCount })}
          </p>
          {blockedGatePlain !== null ? (
            <p className="text-xs leading-5 text-muted-foreground">{blockedGatePlain.hint}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {blockedGatePlain !== null ? (
            <>
              <button
                type="button"
                data-testid="followup-next-action"
                onClick={() => onNavigate(blockedGatePlain.actionView)}
                className="rounded-md border border-primary/40 bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {blockedGatePlain.actionLabel}
              </button>
              {blockedGate === "consistency" ? (
                <button
                  type="button"
                  data-testid="followup-canon-action"
                  onClick={() => onNavigate("canonEditor")}
                  className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t("followupCenter.nextStep.goCanonCorrection")}
                </button>
              ) : null}
            </>
          ) : isEmpty ? (
            <button
              type="button"
              data-testid="followup-continue-writing"
              onClick={() => onNavigate("wiki")}
              className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t("followupCenter.nextStep.continueWriting")}
            </button>
          ) : null}
        </div>
      </div>
    </ReportSection>
  )
}

function FollowupBlockingSection({
  queue,
  gateSpecs,
  t,
  onNavigate,
  compact = false,
}: {
  readonly queue: readonly BlockingQueueItem[]
  readonly gateSpecs: GateSpecRegistry
  readonly t: TranslateFn
  readonly onNavigate: (view: FollowupTargetView) => void
  readonly compact?: boolean
}) {
  if (queue.length === 0) return null
  return (
    <div data-testid="followup-blocking" className="min-w-0 space-y-2">
      <h3 className="text-xs font-semibold text-foreground">
        {t("followupCenter.blocking.heading", { count: queue.length })}
      </h3>
      <ul className={queue.length === 1 || compact ? "grid grid-cols-1 gap-2" : "grid grid-cols-1 gap-2 lg:grid-cols-2"}>
        {queue.map((entry) => {
          const plain = resolveGatePlain(gateSpecs, entry.gate)
          return (
            <li
              key={entry.gate}
              data-testid={`followup-blocking-item-${entry.gate}`}
              data-priority={`P${entry.priority}`}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-card px-4 py-3 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-semibold text-destructive">
                    {plain.stepLabel}
                  </span>
                  <span className="text-sm font-semibold text-foreground">
                    {t("followupCenter.blocking.itemFailed", { title: plain.title })}
                  </span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    {entry.blockedBy === null
                      ? t("followupCenter.blocking.primaryBlocker")
                      : t("followupCenter.blocking.blockedByGate", {
                          gate: resolveGatePlain(gateSpecs, entry.blockedBy).title,
                        })}
                  </span>
                  {entry.evidenceCount > 0 ? (
                    <span className="tabular-nums text-[11px] text-muted-foreground">
                      {t("followupCenter.blocking.evidenceCount", { count: entry.evidenceCount })}
                    </span>
                  ) : null}
                </div>
                <p className="text-xs leading-5 text-muted-foreground">{plain.hint}</p>
              </div>
              <button
                type="button"
                data-testid={`followup-blocking-action-${entry.gate}`}
                onClick={() => onNavigate(plain.actionView)}
                className="shrink-0 rounded-md border border-primary/40 bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {plain.actionLabel}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function FollowupPendingItemsList({
  pendingItems,
  typeLabels,
  t,
  onResolveItem,
  onDismissItem,
}: {
  readonly pendingItems: readonly ReviewItem[]
  readonly typeLabels: Readonly<Record<ReviewItem["type"], string>>
  readonly t: TranslateFn
  readonly onResolveItem: (id: string, action: string) => void
  readonly onDismissItem: (id: string) => void
}) {
  if (pendingItems.length === 0) return null
  return (
    <div className="mb-2">
      <h4 className="mb-1 text-xs font-medium">
        {t("followupCenter.items.pendingHeading", { count: pendingItems.length })}
      </h4>
      <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
        {pendingItems.map((item) => (
          <li
            key={item.id}
            data-testid={`followup-item-${item.id}`}
            className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
          >
            <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {resolveReviewTypeLabel(typeLabels, item.type)}
            </span>
            <span className="font-medium">{item.title}</span>
            <span className="text-muted-foreground">{item.description}</span>
            {item.type === "contradiction" ? (
              item.options.map((option) => (
                <button
                  key={option.action}
                  type="button"
                  className="rounded border border-border bg-background px-2 py-1 text-xs"
                  data-testid={`followup-option-${item.id}-${option.action}`}
                  onClick={() => onResolveItem(item.id, option.action)}
                >
                  {option.label}
                </button>
              ))
            ) : (
              <button
                type="button"
                className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                data-testid={`followup-resolve-${item.id}`}
                onClick={() => onResolveItem(item.id, item.options[0]?.action ?? "accept")}
              >
                {t("followupCenter.items.resolve")}
              </button>
            )}
            <button
              type="button"
              className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
              data-testid={`followup-dismiss-${item.id}`}
              onClick={() => onDismissItem(item.id)}
            >
              {t("followupCenter.items.dismiss")}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function FollowupChapterEntriesList({
  novelReviewEntries,
  openNote,
  t,
  onOpenEntry,
  onDismissEntry,
}: {
  readonly novelReviewEntries: readonly NovelReviewEntry[]
  readonly openNote: string | null
  readonly t: TranslateFn
  readonly onOpenEntry: (entry: NovelReviewEntry) => Promise<void>
  readonly onDismissEntry: (id: string) => void
}) {
  if (novelReviewEntries.length === 0) return null
  return (
    <div className="mb-2">
      <h4 className="mb-1 text-xs font-medium">
        {t("followupCenter.items.chapterEntriesHeading", { count: novelReviewEntries.length })}
      </h4>
      <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
        {novelReviewEntries.map((entry) => (
          <li
            key={entry.id}
            data-testid={`followup-entry-${entry.id}`}
            className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
          >
            <span className="font-medium">
              {t("followupCenter.items.chapterEntryTitle", { chapter: entry.chapterNumber })}
            </span>
            <span className="text-muted-foreground">
              {t("followupCenter.items.chapterEntryFindings", { count: entry.results.length })}
            </span>
            <span className="text-muted-foreground">
              {entry.resolved
                ? t("followupCenter.items.entryStatusResolved")
                : t("followupCenter.items.entryStatusPending")}
            </span>
            <button
              type="button"
              className="rounded border border-border bg-background px-2 py-1 text-xs"
              data-testid={`followup-entry-open-${entry.id}`}
              onClick={() => void onOpenEntry(entry)}
            >
              {t("followupCenter.items.openInChapter")}
            </button>
            {!entry.resolved ? (
              <button
                type="button"
                className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                data-testid={`followup-entry-resolve-${entry.id}`}
                onClick={() => onDismissEntry(entry.id)}
              >
                {t("followupCenter.items.markResolved")}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {openNote ? (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="followup-open-note">
          {openNote}
        </p>
      ) : null}
    </div>
  )
}

function FollowupResolvedItemsList({
  resolvedItems,
  typeLabels,
  t,
  onDismissItem,
}: {
  readonly resolvedItems: readonly ReviewItem[]
  readonly typeLabels: Readonly<Record<ReviewItem["type"], string>>
  readonly t: TranslateFn
  readonly onDismissItem: (id: string) => void
}) {
  if (resolvedItems.length === 0) return null
  return (
    <div>
      <h4 className="mb-1 text-xs font-medium">
        {t("followupCenter.items.resolvedHeading", { count: resolvedItems.length })}
      </h4>
      <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
        {resolvedItems.map((item) => (
          <li
            key={item.id}
            data-testid={`followup-item-${item.id}`}
            className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
          >
            <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {resolveReviewTypeLabel(typeLabels, item.type)}
            </span>
            <span className="font-medium">{item.title}</span>
            <span className="text-muted-foreground">
              {item.resolvedAction !== undefined
                ? t("followupCenter.items.resolvedWithAction", { action: item.resolvedAction })
                : t("followupCenter.items.resolvedBadge")}
            </span>
            <button
              type="button"
              className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
              data-testid={`followup-dismiss-${item.id}`}
              onClick={() => onDismissItem(item.id)}
            >
              {t("followupCenter.items.remove")}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function FollowupReviewItemsSection({
  pendingItems,
  resolvedItems,
  novelReviewEntries,
  pendingCount,
  resolvedCount,
  hasResolved,
  batchSkippedCount,
  typeLabels,
  openNote,
  t,
  onResolveAllPending,
  onClearResolved,
  onResolveItem,
  onDismissItem,
  onOpenEntry,
  onDismissEntry,
}: {
  readonly pendingItems: readonly ReviewItem[]
  readonly resolvedItems: readonly ReviewItem[]
  readonly novelReviewEntries: readonly NovelReviewEntry[]
  readonly pendingCount: number
  readonly resolvedCount: number
  readonly hasResolved: boolean
  readonly batchSkippedCount: number
  readonly typeLabels: Readonly<Record<ReviewItem["type"], string>>
  readonly openNote: string | null
  readonly t: TranslateFn
  readonly onResolveAllPending: () => void
  readonly onClearResolved: () => void
  readonly onResolveItem: (id: string, action: string) => void
  readonly onDismissItem: (id: string) => void
  readonly onOpenEntry: (entry: NovelReviewEntry) => Promise<void>
  readonly onDismissEntry: (id: string) => void
}) {
  return (
    <div className="mb-3" data-testid="followup-items">
      <h3 className="mb-1 text-xs font-semibold">
        {t("followupCenter.items.heading", { pending: pendingCount, resolved: resolvedCount })}
      </h3>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
          data-testid="followup-resolve-all"
          disabled={pendingCount === 0}
          onClick={onResolveAllPending}
        >
          {t("followupCenter.items.resolveAll")}
        </button>
        <button
          type="button"
          className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
          data-testid="followup-clear-resolved"
          disabled={!hasResolved}
          onClick={onClearResolved}
        >
          {t("followupCenter.items.clearResolved")}
        </button>
      </div>
      {batchSkippedCount > 0 ? (
        <div className="mb-3">
          <ReportCallout tone="warn" testId="followup-batch-skipped-notice">
            {t("review.batchSkippedDestructive", {
              count: batchSkippedCount,
              defaultValue: "Skipped {{count}} item(s) requiring individual confirmation or file actions.",
            })}
          </ReportCallout>
        </div>
      ) : null}
      <FollowupPendingItemsList
        pendingItems={pendingItems}
        typeLabels={typeLabels}
        t={t}
        onResolveItem={onResolveItem}
        onDismissItem={onDismissItem}
      />
      <FollowupChapterEntriesList
        novelReviewEntries={novelReviewEntries}
        openNote={openNote}
        t={t}
        onOpenEntry={onOpenEntry}
        onDismissEntry={onDismissEntry}
      />
      <FollowupResolvedItemsList
        resolvedItems={resolvedItems}
        typeLabels={typeLabels}
        t={t}
        onDismissItem={onDismissItem}
      />
    </div>
  )
}

export function FollowupCenterView({ projectPath, ledger, deps }: FollowupCenterViewProps) {
  const { t } = useTranslation()
  const items = useReviewStore((s) => s.items)
  const novelReviewEntries = useReviewStore((s) => s.novelReviewEntries)
  const resolveItem = useReviewStore((s) => s.resolveItem)
  const resolveAllPending = useReviewStore((s) => s.resolveAllPending)
  const dismissItem = useReviewStore((s) => s.dismissItem)
  const dismissNovelReviewEntry = useReviewStore((s) => s.dismissNovelReviewEntry)
  const clearResolvedAll = useReviewStore((s) => s.clearResolvedAll)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const reviewTypeLabels = useMemo(() => buildReviewTypeLabels(t), [t])
  const gateSpecs = useMemo(() => buildGateSpecRegistry(t), [t])
  const gateStatusMap = useMemo(() => buildGateStatusMap(t), [t])

  const { openNote, resetOpenState, openEntryInChapter } = useOpenChapterEntry(projectPath, t)
  const { loaded, loadedDeps, failed } = useFollowupLedger(projectPath, ledger, deps, resetOpenState)

  const snapshot = useMemo<EvidenceSnapshot | null>(
    () =>
      failed
        ? buildDashboardEvidenceSnapshot(createRunEventLedger())
        : loaded === null
          ? null
          : buildDashboardEvidenceSnapshot(loaded),
    [failed, loaded],
  )
  const queue = useMemo<readonly BlockingQueueItem[]>(
    () => (loaded === null ? [] : buildBlockingQueue(loaded)),
    [loaded],
  )
  const { loopStats, retryDiffs } = useMemo(() => deriveLedgerMetrics(loaded), [loaded])

  const pendingItems = useMemo(() => items.filter((item) => !item.resolved), [items])
  const resolvedItems = useMemo(() => items.filter((item) => item.resolved), [items])
  const pendingEntries = useMemo(() => novelReviewEntries.filter((entry) => !entry.resolved), [novelReviewEntries])
  const resolvedEntries = useMemo(() => novelReviewEntries.filter((entry) => entry.resolved), [novelReviewEntries])
  const pendingCount = pendingItems.length + pendingEntries.length
  const resolvedCount = resolvedItems.length + resolvedEntries.length

  const hasReview = items.length > 0 || novelReviewEntries.length > 0
  const hasBlocking = queue.length > 0
  const hasTelemetry = (loopStats !== null && loopStats.totals.failRuns > 0) || retryDiffs.length > 0
  const isEmpty = !hasReview && !hasBlocking
  const blockedGate = snapshot !== null && snapshot.blocked ? snapshot.blockingGate : null

  const [batchSkippedCount, setBatchSkippedCount] = useState(0)

  useEffect(() => {
    setBatchSkippedCount(0)
  }, [projectPath])

  const handleResolveItem = useCallback(
    (id: string, action: string) => {
      if (!isPrefixedReviewAction(action)) {
        resolveItem(id, action)
        return
      }
      const wikiState = useWikiStore.getState()
      const activeProject = projectPath ? { path: projectPath } : null
      void executeReviewItemAction({
        id,
        action,
        project: activeProject,
        items,
        setFileTree: wikiState.setFileTree,
        resolveItem,
        t,
        preservePlainAction: true,
      })
    },
    [items, projectPath, resolveItem, t],
  )

  // 批量操作：无副作用项走原子 resolveAllPending；含带前缀副作用项时跳过矛盾项与副作用项并展示提示。
  const handleResolveAllPending = useCallback(() => {
    const nonContradictionPending = pendingItems.filter((item) => item.type !== "contradiction")
    const skippedSideEffects = nonContradictionPending.filter(hasPrefixedSideEffectAction)
    if (skippedSideEffects.length === 0) {
      setBatchSkippedCount(0)
      resolveAllPending()
      return
    }
    const safeTargets = nonContradictionPending.filter((item) => !hasPrefixedSideEffectAction(item))
    for (const item of safeTargets) {
      resolveItem(item.id, item.options[0]?.action ?? "accept")
    }
    if (pendingEntries.length > 0) {
      useReviewStore.setState((prev) => ({
        novelReviewEntries: prev.novelReviewEntries.map((entry) =>
          entry.resolved ? entry : { ...entry, resolved: true },
        ),
      }))
    }
    setBatchSkippedCount(skippedSideEffects.length)
  }, [pendingEntries.length, pendingItems, resolveAllPending, resolveItem])

  const visibleBatchSkippedCount = useMemo(
    () =>
      pendingItems.some((item) => item.type !== "contradiction" && hasPrefixedSideEffectAction(item))
        ? batchSkippedCount
        : 0,
    [batchSkippedCount, pendingItems],
  )

  return (
    <ReportPage
      testId="followup-center-view"
      title={t("followupCenter.title")}
      description={t("followupCenter.description")}
    >
      {!loadedDeps ? (
        <p className="text-sm text-muted-foreground" data-testid="followup-loading">
          {t("followupCenter.loading")}
        </p>
      ) : (
        <>
          <FollowupNextStepSection
            blockedGate={blockedGate}
            isEmpty={isEmpty}
            pendingCount={pendingCount}
            gateSpecs={gateSpecs}
            t={t}
            onNavigate={setActiveView}
          />
          {failed ? (
            <ReportCallout tone="warn" testId="followup-ledger-failed">
              {t("followupCenter.ledgerLoadFailed")}
            </ReportCallout>
          ) : null}
          {blockedGate !== null ? (
            <ReportCallout tone="error" testId="followup-blocked-banner">
              {t("followupCenter.blockedBanner", {
                gate: resolveGatePlain(gateSpecs, blockedGate).shortLabel,
              })}
            </ReportCallout>
          ) : null}
          {isEmpty ? (
            <EditorialEmptyState
              testId="followup-empty"
              className="min-h-0 flex-1 py-4 sm:py-6"
              icon={<CheckCircle2 className="h-5 w-5" />}
              title={t("followupCenter.title")}
              description={t("followupCenter.empty")}
            />
          ) : null}
          <FollowupVisualSummary
            snapshot={snapshot}
            pendingCount={pendingCount}
            resolvedCount={resolvedCount}
            items={items}
            novelReviewEntries={novelReviewEntries}
            loopClosureRate={loopStats && loopStats.totals.failRuns > 0 ? loopStats.totals.closureRate : null}
            typeLabels={reviewTypeLabels}
            onSelectGate={(gate) => setActiveView(resolveGatePlain(gateSpecs, gate).actionView)}
          />
          {hasReview ? (
            <FollowupReviewItemsSection
              pendingItems={pendingItems}
              resolvedItems={resolvedItems}
              novelReviewEntries={novelReviewEntries}
              pendingCount={pendingCount}
              resolvedCount={resolvedCount}
              hasResolved={resolvedItems.length > 0 || resolvedEntries.length > 0}
              batchSkippedCount={visibleBatchSkippedCount}
              typeLabels={reviewTypeLabels}
              openNote={openNote}
              t={t}
              onResolveAllPending={handleResolveAllPending}
              onClearResolved={clearResolvedAll}
              onResolveItem={handleResolveItem}
              onDismissItem={dismissItem}
              onOpenEntry={openEntryInChapter}
              onDismissEntry={dismissNovelReviewEntry}
            />
          ) : null}
          {hasBlocking && hasTelemetry ? (
            <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
              <FollowupBlockingSection
                queue={queue}
                gateSpecs={gateSpecs}
                t={t}
                onNavigate={setActiveView}
                compact
              />
              <FollowupLedgerTelemetrySection
                loopStats={loopStats}
                retryDiffs={retryDiffs}
                gateSpecs={gateSpecs}
                statusMap={gateStatusMap}
                t={t}
              />
            </div>
          ) : (
            <>
              <FollowupBlockingSection queue={queue} gateSpecs={gateSpecs} t={t} onNavigate={setActiveView} />
              <FollowupLedgerTelemetrySection
                loopStats={loopStats}
                retryDiffs={retryDiffs}
                gateSpecs={gateSpecs}
                statusMap={gateStatusMap}
                t={t}
              />
            </>
          )}
        </>
      )}
    </ReportPage>
  )
}
