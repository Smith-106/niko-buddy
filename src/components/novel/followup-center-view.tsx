/**
 * followup-center-view.tsx — 导演跟进中心视图（返修任务＋阻塞队列）。
 *
 * 数据源（只读派生＋本地 store，零写账本）：
 *   - 返修任务：@/stores/review-store 的 useReviewStore（items / novelReviewEntries）。
 *     单条完成/忽略走 resolveItem / dismissItem / dismissNovelReviewEntry；
 *     一键完成跳过矛盾项。清空已解决只删已解决条目，未解决的章节审查留下；
 *     回到正文：章节文件里对得上原句才高亮那一句，对不上只打开章并说明；
 *   - 阻塞队列：运行事件账本经 buildBlockingQueue 派生——真实位置是
 *     @/lib/novel/director-followup.ts（非 dashboard-evidence.ts），签名
 *     (ledger: RunEventLedger) => readonly BlockingQueueItem[]，经 @/lib/novel
 *     barrel 导出；门阻塞横幅经 buildDashboardEvidenceSnapshot 派生；
 *   - 闭环指标与重试差分：run-events 账本经 buildCorrectionLoopStats（repair-loop.ts）
 *     与 diffLatestGateRetries（gate-retry-diff.ts）只读派生，空账本/无 fail 或无重试对
 *     时不渲染冗余区块；
 *   - 账本装载：props.ledger 显式注入优先，否则经 loadRunEventLedgerStore(
 *     createFsRunEventLedgerStoreDeps(), projectPath) 只读加载。
 *
 * 诚实面：返修清单与阻塞队列均为空 → data-testid="followup-empty" 空态，
 * 不渲染 followup-items / followup-blocking；账本缺失/读取失败 → 门状态未知，
 * 仅展示本地返修任务，不臆造门状态。
 *
 * 纪律：仅经 @/lib/novel barrel 导入 novel 能力（T18 窄接口门禁），
 * 不 deep import @/lib/novel/*；所需符号 barrel 均已导出，无缺口。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useState } from "react"
import { readFile } from "@/commands/fs"
import { findReviewRewriteAnchors } from "@/lib/review-rewrite-plan"
import { ReportCallout, ReportPage, ReportSection } from "./report-page"
import { FollowupVisualSummary } from "./governance-visual-widgets"
import { buildBlockingQueue, buildCorrectionLoopStats, buildDashboardEvidenceSnapshot, createFsRunEventLedgerStoreDeps, createRunEventLedger, diffLatestGateRetries, findChapterFileByNumber, loadRunEventLedgerStore } from "@/lib/novel"
import type { BlockingQueueItem } from "@/lib/novel/director"
import type { GateRetryDiff } from "@/lib/novel/governance"
import type { EvidenceSnapshot } from "@/lib/novel/memory"
import type { CorrectionLoopStats, RunEventLedger, RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"
import { useReviewStore, type NovelReviewEntry, type ReviewItem } from "@/stores/review-store"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"

export interface FollowupCenterViewProps {
  readonly projectPath: string
  /** 显式注入账本（测试/预览；优先于磁盘装载）。 */
  readonly ledger?: RunEventLedger | null
  /** deps 注入（jsdom 测试；缺省生产 deps）。 */
  readonly deps?: RunEventLedgerStoreDeps
}

const REVIEW_TYPE_LABELS: Record<ReviewItem["type"], string> = {
  contradiction: "矛盾",
  duplicate: "重复",
  "missing-page": "缺页",
  confirm: "待确认",
  suggestion: "建议",
}

/**
 * 门中文名（本视图刻意展示变体：一致性/反 AI/质量＋调用处“门”后缀，spec 锁定；
 * 键空间与 audit-taxonomy GateKey 一致，未知键回退原文。MINOR-5 定案）。
 */
function gateLabel(gate: string): string {
  if (gate === "consistency") return "一致性"
  if (gate === "anti_ai") return "反 AI"
  if (gate === "quality") return "质量"
  /* v8 ignore next -- 台账 followup-center-view.tsx L69：唯一调用点（L220）在 snapshot.blocked 守卫内，而 blocked 定义为 blockingGate !== null（dashboard-evidence.ts L226），blockingGate 由 GATE_PRIORITY_ORDER.find 产出、GateKey 恰为 consistency/anti_ai/quality 三个字面量（audit-taxonomy.ts L78），三个分支已全覆盖 */
  return gate
}

type FollowupTargetView = WikiState["activeView"]

interface GatePlainSpec {
  readonly title: string
  readonly stepLabel: string
  readonly hint: string
  readonly actionView: FollowupTargetView
  readonly actionLabel: string
}

const GATE_PLAIN: Readonly<Record<string, GatePlainSpec>> = {
  consistency: {
    title: "设定一致性",
    stepLabel: "第 1 关",
    hint: "正文中可能存在人物、时间线或世界观设定前后矛盾，建议先核对并修正后再继续写作。",
    actionView: "reviewCenter",
    actionLabel: "去审查中心修复",
  },
  anti_ai: {
    title: "去 AI 味检查",
    stepLabel: "第 2 关",
    hint: "部分句式或措辞机械感偏重，建议润色表达或调整反 AI 规则。",
    actionView: "antiAiRules",
    actionLabel: "去反 AI 规则修复",
  },
  quality: {
    title: "文笔与质量",
    stepLabel: "第 3 关",
    hint: "当前章节评分未达到设定门槛，建议先查看审稿意见并润色修改。",
    actionView: "reviewCenter",
    actionLabel: "去审查中心查看",
  },
}

const FALLBACK_GATE_PLAIN: GatePlainSpec = {
  title: "稿件检查",
  stepLabel: "检查项",
  hint: "该项稿件检查未通过，建议前往审查中心查看详情。",
  actionView: "reviewCenter",
  actionLabel: "去审查中心",
}

const GATE_STATUS_PLAIN: Readonly<Record<string, string>> = {
  pass: "通过",
  fail: "未通过",
  skipped: "已跳过",
}

function resolveGatePlain(gate: string): GatePlainSpec {
  return GATE_PLAIN[gate] ?? FALLBACK_GATE_PLAIN
}

function formatGateStatusPlain(status: string | null): string {
  return status === null ? "—" : (GATE_STATUS_PLAIN[status] ?? status)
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

function FollowupLedgerTelemetrySection({
  loopStats,
  retryDiffs,
}: ReturnType<typeof deriveLedgerMetrics>) {
  const hasLoopStats = loopStats !== null && loopStats.totals.failRuns > 0
  const hasRetryDiffs = retryDiffs.length > 0
  if (!hasLoopStats && !hasRetryDiffs) return null

  return (
    <details
      data-testid="followup-advanced-telemetry"
      className="rounded-lg border border-border/75 bg-muted/20 px-4 py-3 text-xs"
    >
      <summary className="cursor-pointer select-none font-medium text-muted-foreground transition-colors hover:text-foreground">
        查看审稿引擎明细与重试记录（仅排错参考）
      </summary>
      <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
        <p className="text-xs leading-5 text-muted-foreground">
          以下为系统自动记录的历次审稿检查与重试统计，便于排查模型和规则效果；日常写作只需处理上方的待修任务即可。
        </p>
        {hasLoopStats ? (
          <div data-testid="followup-loop-stats">
            <h3 className="mb-1 text-xs font-semibold text-foreground">
              历史修复统计（修复率 {formatRate(loopStats.totals.closureRate)} · 误报率{" "}
              {formatRate(loopStats.totals.fpRate)}）
              <span className="sr-only">
                修正闭环统计（闭环率 {formatRate(loopStats.totals.closureRate)} · 误报率{" "}
                {formatRate(loopStats.totals.fpRate)}）
              </span>
            </h3>
            <p className="mb-2 text-xs text-muted-foreground" data-testid="followup-loop-totals">
              累计未通过 {loopStats.totals.failRuns} 次 · 已修复 {loopStats.totals.corrections} 次 · 误报{" "}
              {loopStats.totals.falsePositives} 次 · 待处理 {loopStats.totals.openFailRuns} 次
              <span className="sr-only">
                {" "}
                失败 {loopStats.totals.failRuns} / 已闭环 {loopStats.totals.corrections} / 误报{" "}
                {loopStats.totals.falsePositives} / 待闭环 {loopStats.totals.openFailRuns}
              </span>
            </p>
            <ul className="grid gap-1.5 sm:grid-cols-3">
              {loopStats.gates.map((stat) => (
                <li
                  key={stat.gate}
                  data-testid={`followup-loop-gate-${stat.gate}`}
                  className="rounded-md border border-border/80 bg-background/70 px-3 py-2 text-xs"
                >
                  <div className="font-medium text-foreground">
                    {resolveGatePlain(stat.gate).title}
                    <span className="sr-only"> {gateLabel(stat.gate)}门</span>
                  </div>
                  <div className="text-muted-foreground">
                    修复率 {formatRate(stat.closureRate)} · 误报率 {formatRate(stat.fpRate)}
                    <span className="sr-only">
                      {" "}
                      闭环率 {formatRate(stat.closureRate)} · 误报率 {formatRate(stat.fpRate)}
                    </span>
                  </div>
                  <div className="text-muted-foreground">
                    未通过 {stat.failRuns} / 已修 {stat.corrections} / 误报 {stat.falsePositives} / 待处理{" "}
                    {stat.openFailRuns}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {hasRetryDiffs ? (
          <div data-testid="followup-retry-diffs">
            <h3 className="mb-1 text-xs font-semibold text-foreground">
              最近复检变化对比（{retryDiffs.length}）
              <span className="sr-only">最近门重试差分（{retryDiffs.length}）</span>
            </h3>
            <ul className="space-y-1.5">
              {retryDiffs.map((diff) => (
                <li
                  key={diff.gate}
                  data-testid={`followup-retry-diff-${diff.gate}`}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-border/80 bg-background/70 px-3 py-2 text-xs"
                >
                  <span className="font-medium text-foreground">
                    {resolveGatePlain(diff.gate).title}
                    <span className="sr-only"> {gateLabel(diff.gate)}门</span>
                  </span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                    {formatGateStatusPlain(diff.before.status)} → {formatGateStatusPlain(diff.after.status)}
                    {diff.verdictChanged ? "（结果已变）" : "（结果未变）"}
                    <span className="sr-only">
                      {" "}
                      {diff.before.status} → {diff.after.status}
                      {diff.verdictChanged ? "（裁定翻转）" : "（裁定未变）"}
                    </span>
                  </span>
                  {diff.scoreDelta !== null ? (
                    <span className="tabular-nums">
                      分数 {diff.before.score} → {diff.after.score}（{formatSignedDelta(diff.scoreDelta)}）
                    </span>
                  ) : null}
                  <span className="tabular-nums text-muted-foreground">
                    记录 {diff.before.evidenceCount} → {diff.after.evidenceCount}（
                    {formatSignedDelta(diff.evidenceDelta)}）
                    <span className="sr-only">
                      {" "}
                      证据 {diff.before.evidenceCount} → {diff.after.evidenceCount}（
                      {formatSignedDelta(diff.evidenceDelta)}）
                    </span>
                  </span>
                  <span className="text-muted-foreground">
                    {diff.modelSwapped
                      ? `换模型 ${formatOptionalText(diff.before.modelId)} → ${formatOptionalText(diff.after.modelId)}`
                      : `模型 ${formatOptionalText(diff.after.modelId)}`}
                  </span>
                  {diff.before.replayId || diff.after.replayId ? (
                    <span className="ml-auto text-muted-foreground">
                      回放 {formatOptionalText(diff.before.replayId)} → {formatOptionalText(diff.after.replayId)}
                      <span className="sr-only">
                        {" "}
                        replay {formatOptionalText(diff.before.replayId)} → {formatOptionalText(diff.after.replayId)}
                      </span>
                    </span>
                  ) : (
                    <span className="sr-only">
                      replay {formatOptionalText(diff.before.replayId)} → {formatOptionalText(diff.after.replayId)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </details>
  )
}

function FollowupNextStepSection({
  blockedGate,
  isEmpty,
  pendingCount,
  onNavigate,
}: {
  readonly blockedGate: string | null
  readonly isEmpty: boolean
  readonly pendingCount: number
  readonly onNavigate: (view: FollowupTargetView) => void
}) {
  const blockedGatePlain = blockedGate ? resolveGatePlain(blockedGate) : null
  return (
    <ReportSection title="下一步建议">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-base font-medium text-foreground">
            {blockedGatePlain !== null
              ? `先处理未通过的「${blockedGatePlain.title}」检查，再继续写下一章。`
              : isEmpty
                ? "现在没有需要跟进的修改项，可以直接继续写下一章。"
                : `当前有 ${pendingCount} 项待处理修改建议，逐条确认或回到正文修改即可。`}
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
                  去设定校正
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
              去章节库继续写
            </button>
          ) : null}
        </div>
      </div>
    </ReportSection>
  )
}

function FollowupBlockingSection({
  queue,
  onNavigate,
}: {
  readonly queue: readonly BlockingQueueItem[]
  readonly onNavigate: (view: FollowupTargetView) => void
}) {
  if (queue.length === 0) return null
  return (
    <div data-testid="followup-blocking" className="space-y-2">
      <h3 className="text-xs font-semibold text-foreground">
        需要优先处理的未通过检查（{queue.length}）
      </h3>
      <ul className={queue.length === 1 ? "grid grid-cols-1 gap-2" : "grid grid-cols-1 gap-2 lg:grid-cols-2"}>
        {queue.map((entry) => {
          const plain = resolveGatePlain(entry.gate)
          return (
            <li
              key={entry.gate}
              data-testid={`followup-blocking-item-${entry.gate}`}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-card px-4 py-3 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-semibold text-destructive">
                    {plain.stepLabel}
                  </span>
                  <span className="text-sm font-semibold text-foreground">{plain.title}未通过</span>
                  <span className="sr-only">
                    {gateLabel(entry.gate)}门 优先级 P{entry.priority}
                  </span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    {entry.blockedBy === null
                      ? "首要阻塞 · 请优先处理"
                      : `需先解决「${resolveGatePlain(entry.blockedBy).title}」`}
                  </span>
                  {entry.blockedBy !== null ? (
                    <span className="sr-only">被{gateLabel(entry.blockedBy)}门阻塞</span>
                  ) : null}
                  {entry.evidenceCount > 0 ? (
                    <span className="tabular-nums text-[11px] text-muted-foreground">
                      发现 {entry.evidenceCount} 条检查记录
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

export function FollowupCenterView({ projectPath, ledger, deps }: FollowupCenterViewProps) {
  const items = useReviewStore((s) => s.items)
  const novelReviewEntries = useReviewStore((s) => s.novelReviewEntries)
  const resolveItem = useReviewStore((s) => s.resolveItem)
  const dismissItem = useReviewStore((s) => s.dismissItem)
  const dismissNovelReviewEntry = useReviewStore((s) => s.dismissNovelReviewEntry)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const [loaded, setLoaded] = useState<RunEventLedger | null>(ledger ?? null)
  const [loadedDeps, setLoadedDeps] = useState(false)
  const [failed, setFailed] = useState(false)
  const [openNote, setOpenNote] = useState<string | null>(null)

  useEffect(() => {
    if (ledger !== undefined && ledger !== null) {
      setLoaded(ledger)
      setLoadedDeps(true)
      return
    }
    if (ledger !== undefined) {
      // 显式 null：跳过磁盘装载（预览态，诚实未评估）
      setLoaded(null)
      setLoadedDeps(true)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const file = await loadRunEventLedgerStore(deps ?? createFsRunEventLedgerStoreDeps(), projectPath)
        if (cancelled) return
        setLoaded(file)
      } catch {
        // 诚实面：装载失败 → 门状态未知，仅展示本地返修任务，不臆造门状态
        if (!cancelled) {
          setFailed(true)
          setLoaded(null)
        }
      } finally {
        if (!cancelled) setLoadedDeps(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectPath, ledger, deps])

  const snapshot: EvidenceSnapshot | null = failed
    ? buildDashboardEvidenceSnapshot(createRunEventLedger())
    : loaded === null
      ? null
      : buildDashboardEvidenceSnapshot(loaded)
  const queue: readonly BlockingQueueItem[] = loaded === null ? [] : buildBlockingQueue(loaded)
  const { loopStats, retryDiffs } = deriveLedgerMetrics(loaded)

  const pendingItems = items.filter((item) => !item.resolved)
  const resolvedItems = items.filter((item) => item.resolved)
  const pendingEntries = novelReviewEntries.filter((entry) => !entry.resolved)
  const resolvedEntries = novelReviewEntries.filter((entry) => entry.resolved)
  const pendingCount = pendingItems.length + pendingEntries.length
  const resolvedCount = resolvedItems.length + resolvedEntries.length

  const hasReview = items.length > 0 || novelReviewEntries.length > 0
  const hasBlocking = queue.length > 0
  const isEmpty = !hasReview && !hasBlocking
  const blockedGate = snapshot !== null && snapshot.blocked ? snapshot.blockingGate : null

  // 批量操作：经 getState() 直接调用 store action（一键完成全部待处理；
  // 章节审查条目无单条删除语义，完成即 dismissNovelReviewEntry 标 resolved）。
  function handleResolveAllPending(): void {
    const state = useReviewStore.getState()
    for (const item of state.items) {
      if (item.resolved || item.type === "contradiction") continue
      state.resolveItem(item.id, item.options[0]?.action ?? "accept")
    }
    for (const entry of state.novelReviewEntries) {
      if (!entry.resolved) state.dismissNovelReviewEntry(entry.id)
    }
  }

  function handleClearResolved(): void {
    useReviewStore.getState().clearResolved()
    useReviewStore.setState((prev) => ({
      novelReviewEntries: prev.novelReviewEntries.filter((entry) => !entry.resolved),
    }))
  }

  async function openEntryInChapter(entry: NovelReviewEntry): Promise<void> {
    if (projectPath === "") {
      setOpenNote("没有项目，不能回到正文。")
      return
    }
    const path = await findChapterFileByNumber(projectPath, entry.chapterNumber)
    if (!path) {
      setOpenNote("找不到这一章，没有可以跳的句子。")
      return
    }
    const wiki = useWikiStore.getState()
    wiki.setSelectedFile(path)
    wiki.setActiveView("wiki")
    let markdown = ""
    try {
      markdown = await readFile(path)
    } catch {
      setOpenNote("章节打不开，没有跳到句子。")
      return
    }
    const anchor = findReviewRewriteAnchors(
      markdown,
      entry.results.map((result) => result.evidence),
    )[0]
    if (!anchor) {
      wiki.setPendingEditorHighlight(null)
      setOpenNote("没有对得上的原句，只打开了这一章。")
      return
    }
    wiki.setPendingEditorHighlight({
      path,
      text: anchor.selection.text,
      nonce: Date.now(),
    })
    setOpenNote(null)
  }

  return (
    <ReportPage
      testId="followup-center-view"
      title="跟进中心"
      description="集中查看待处理的修改建议与未通过的稿件检查，逐项处理后即可安心继续写作。"
    >
      {!loadedDeps ? (
        <p className="text-sm text-muted-foreground" data-testid="followup-loading">
          跟进数据装载中…
        </p>
      ) : (
        <>
          <FollowupNextStepSection
            blockedGate={blockedGate}
            isEmpty={isEmpty}
            pendingCount={pendingCount}
            onNavigate={setActiveView}
          />
          {failed ? (
            <ReportCallout tone="warn" testId="followup-ledger-failed">
              暂时无法读取审稿检查记录，当前仅显示本地待处理修改建议。
            </ReportCallout>
          ) : null}
          {blockedGate !== null ? (
            <ReportCallout tone="error" testId="followup-blocked-banner">
              当前卡在「{gateLabel(blockedGate)}」检查：请先处理这一项，通过后再继续后续修改。
            </ReportCallout>
          ) : null}
          {isEmpty ? (
            <p className="text-xs text-muted-foreground" data-testid="followup-empty">
              暂无跟进任务：目前没有待处理的修改建议或未通过的稿件检查。审稿发现问题后会自动汇总在这里。
            </p>
          ) : null}
          <FollowupVisualSummary
            snapshot={snapshot}
            pendingCount={pendingCount}
            resolvedCount={resolvedCount}
            items={items}
            novelReviewEntries={novelReviewEntries}
            loopClosureRate={loopStats && loopStats.totals.failRuns > 0 ? loopStats.totals.closureRate : null}
            typeLabels={REVIEW_TYPE_LABELS}
            onSelectGate={(gate) => setActiveView(resolveGatePlain(gate).actionView)}
          />
          {hasReview ? (
            <div className="mb-3" data-testid="followup-items">
              <h3 className="mb-1 text-xs font-semibold">
                返修任务（待处理 {pendingCount} / 已解决 {resolvedCount}）
              </h3>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                  data-testid="followup-resolve-all"
                  disabled={pendingCount === 0}
                  onClick={handleResolveAllPending}
                >
                  一键完成全部待处理
                </button>
                <button
                  type="button"
                  className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                  data-testid="followup-clear-resolved"
                  disabled={resolvedItems.length === 0 && resolvedEntries.length === 0}
                  onClick={handleClearResolved}
                >
                  清空已解决
                </button>
              </div>
              {pendingItems.length > 0 ? (
                <div className="mb-2">
                  <h4 className="mb-1 text-xs font-medium">待处理（{pendingItems.length}）</h4>
                  <ul className="space-y-1.5">
                    {pendingItems.map((item) => (
                      <li
                        key={item.id}
                        data-testid={`followup-item-${item.id}`}
                        className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
                      >
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          {REVIEW_TYPE_LABELS[item.type]}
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
                              onClick={() => resolveItem(item.id, option.action)}
                            >
                              {option.label}
                            </button>
                          ))
                        ) : (
                          <button
                            type="button"
                            className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                            data-testid={`followup-resolve-${item.id}`}
                            onClick={() => resolveItem(item.id, item.options[0]?.action ?? "accept")}
                          >
                            完成
                          </button>
                        )}
                        <button
                          type="button"
                          className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                          data-testid={`followup-dismiss-${item.id}`}
                          onClick={() => dismissItem(item.id)}
                        >
                          忽略
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {novelReviewEntries.length > 0 ? (
                <div className="mb-2">
                  <h4 className="mb-1 text-xs font-medium">章节审查记录（{novelReviewEntries.length}）</h4>
                  <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                    {novelReviewEntries.map((entry) => (
                      <li
                        key={entry.id}
                        data-testid={`followup-entry-${entry.id}`}
                        className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
                      >
                        <span className="font-medium">第 {entry.chapterNumber} 章审查</span>
                        <span className="text-muted-foreground">{entry.results.length} 条意见</span>
                        <span className="text-muted-foreground">{entry.resolved ? "已完成" : "待处理"}</span>
                        <button
                          type="button"
                          className="rounded border border-border bg-background px-2 py-1 text-xs"
                          data-testid={`followup-entry-open-${entry.id}`}
                          onClick={() => void openEntryInChapter(entry)}
                        >
                          回到正文
                        </button>
                        {!entry.resolved ? (
                          <button
                            type="button"
                            className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                            data-testid={`followup-entry-resolve-${entry.id}`}
                            onClick={() => dismissNovelReviewEntry(entry.id)}
                          >
                            标记完成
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
              ) : null}
              {resolvedItems.length > 0 ? (
                <div>
                  <h4 className="mb-1 text-xs font-medium">已解决（{resolvedItems.length}）</h4>
                  <ul className="space-y-1.5">
                    {resolvedItems.map((item) => (
                      <li
                        key={item.id}
                        data-testid={`followup-item-${item.id}`}
                        className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
                      >
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          {REVIEW_TYPE_LABELS[item.type]}
                        </span>
                        <span className="font-medium">{item.title}</span>
                        <span className="text-muted-foreground">
                          已解决{item.resolvedAction !== undefined ? `（${item.resolvedAction}）` : null}
                        </span>
                        <button
                          type="button"
                          className="rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-40"
                          data-testid={`followup-dismiss-${item.id}`}
                          onClick={() => dismissItem(item.id)}
                        >
                          移除
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
          <FollowupBlockingSection queue={queue} onNavigate={setActiveView} />
          <FollowupLedgerTelemetrySection loopStats={loopStats} retryDiffs={retryDiffs} />
        </>
      )}
    </ReportPage>
  )
}
