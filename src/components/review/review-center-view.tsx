import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { Clapperboard, X, Wrench } from "lucide-react"
import { ReviewView } from "./review-view"
import { DashboardView } from "@/components/dashboard/dashboard-view"
import { Button } from "@/components/ui/button"
import { CorkboardView } from "@/components/novel/corkboard-view"
import { PlotgridView } from "@/components/novel/plotgrid-view"
import { TimelineView } from "@/components/novel/timeline-view"
import { ArcWorkbench } from "@/components/novel/craft/arc-workbench"
import { ThrillDashboard } from "@/components/novel/craft/thrill-dashboard"
import { StyleRadarPanel } from "@/components/novel/style-radar-panel"
import { loadStyleRadarInput } from "@/lib/novel/de-ai"
import { TechniquePanel } from "@/components/novel/craft/technique-panel"
import { WishDrive } from "@/components/novel/wish-drive"
import type { WishDriveProfile } from "@/components/novel/wish-drive"
import { queryCanonBatch } from "@/components/canon-editor/canon-editor-client"
import { isArcStage } from "@/lib/novel/canon"
import { readFile } from "@/commands/fs"
import { startSixDimensionReviewRun, SIX_REVIEW_DIMENSION_ORDER } from "@/lib/novel/review"
import type { DimensionReviewResult, SixReviewDimensionKey } from "@/lib/novel/review"
import { toErrorMessage } from "@/lib/utils"
import { summarizeReviewRunDone } from "./review-center-helpers"

function isSixReviewDimensionKey(value: string | null): value is SixReviewDimensionKey {
  return SIX_REVIEW_DIMENSION_ORDER.includes(value as SixReviewDimensionKey)
}

// F-010: storyboard 可视化子面板 tab（不新增 activeView，opt-in 默认隐藏）
type StoryboardTab = "corkboard" | "plotgrid" | "timeline"

const STORYBOARD_TABS: Array<{ key: StoryboardTab; labelKey: string }> = [
  { key: "corkboard", labelKey: "reviewCenter.storyboard.corkboard" },
  { key: "plotgrid", labelKey: "reviewCenter.storyboard.plotgrid" },
  { key: "timeline", labelKey: "reviewCenter.storyboard.timeline" },
]

// T29a: craft 子面板 tab（F-06 弧光工作台 / F-07 爽点仪表盘 / F-08 技法面板）
// F8 (Round-8 断链修复): + wish-drive 卡文引导 tab（F-27/T29b 装配可见；props-DI + null 空态安全，
//   数据源走 canon_query_batch motivation/arc 边投影→WishDriveProfile；零 IO/零 invoke 由 canon-editor-client 承载，
//   本组件只做只读投影映射；关闭/空数据时零行为变化）。
type CraftTab = "arc-workbench" | "thrill-dashboard" | "technique-panel" | "wish-drive" | "style-radar"

const CRAFT_TABS: Array<{ key: CraftTab; labelKey: string }> = [
  { key: "arc-workbench", labelKey: "reviewCenter.craftTabs.arcWorkbench" },
  { key: "thrill-dashboard", labelKey: "reviewCenter.craftTabs.thrillDashboard" },
  { key: "technique-panel", labelKey: "reviewCenter.craftTabs.techniquePanel" },
  { key: "wish-drive", labelKey: "reviewCenter.craftTabs.wishDrive" },
  { key: "style-radar", labelKey: "reviewCenter.craftTabs.styleRadar" },
]

export interface WishDriveEdgeProjection {
  edge_kind: string
  predicate: string
  target_id: string
}

/**
 * TASK-008：reviewRun.dimensionResults（DEC-R6=A，结构不动）→ 六维雷达图入参。
 *
 * 只搬真实分数：缺维度 / 非有限数（NaN、Infinity）一律跳过，不补 0 —— 雷达图内部用 0
 * 表示「该维缺席」，伪造 0 会把「这一维没跑」画成「跑出来 0 分」。一条有效分数都没有时
 * 返回 undefined，调用方据此继续走「暂无爽点量化数据」空态（不渲染空雷达）。
 */
export function deriveSixDimScores(
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | null | undefined,
): Partial<Record<SixReviewDimensionKey, number>> | undefined {
  if (!dimensionResults) return undefined
  const scores: Partial<Record<SixReviewDimensionKey, number>> = {}
  let valid = 0
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    const raw = dimensionResults[key]?.score
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue
    scores[key] = raw
    valid += 1
  }
  return valid > 0 ? scores : undefined
}

/**
 * 六维雷达块（TASK-008）。
 *
 * 复用 thrill-dashboard 同一条懒加载路径（`thrill-echarts` 内 echarts bundle 不进主包）。
 * 这里单独渲染的理由：`ThrillDashboard` 在 `result` 为空时直接 return 空态，它内部的
 * 雷达块（thrill-dashboard.tsx 懒加载包装内）需要 `result` 非空才可达；而 reviewCenter
 * 没有任何 thrill-quantifier 结果可传（全仓无 producer）。为不伪造 `ThrillQuantifierResult`
 * 也不改 thrill-dashboard.tsx，只在本组件内把「真实存在的六维分数」画出来。
 */
const SixDimRadar = lazy(() =>
  import("@/components/novel/craft/thrill-echarts").then((m) => ({ default: m.SixDimRadarChart })),
)

function SixDimRadarBlock({ scores }: { scores: Partial<Record<SixReviewDimensionKey, number>> }) {
  return (
    <div
      className="rounded-lg border bg-card p-2"
      data-testid="review-center-six-dim-radar"
      data-six-dim-scores={JSON.stringify(scores)}
    >
      <div className="mb-1 px-1 text-sm font-semibold text-foreground" title="六维评分 0–10 分，越高越好">
        六维雷达（0–10 分，越高越好）
      </div>
      <div className="mx-auto max-w-sm">
        <Suspense
          fallback={
            <div className="flex h-52 items-center justify-center text-xs text-muted-foreground">
              图表加载中…
            </div>
          }
        >
          <SixDimRadar scores={scores} />
        </Suspense>
      </div>
    </div>
  )
}

/**
 * F8 wish-drive 数据源投影：canon motivation/arc 边 → WishDriveProfile（只读映射，fail-open）。
 * 边缺字段/空集 → 返回 null（WishDrive 空态，不拦其余 tab）。wish 取 motivation 边 predicate 首句；
 * motive 取 motivation 边 target_id 非空去重；wmaAction 暂无专列边→空（A-22.6 自洽第3条仅在承诺后段要求行动证据，
 * 空数组语义=无证据而非缺省值）；arcStage 取 arc 边 predicate 经 isArcStage 兜底（脏值→null→arc_stage_invalid 门拦下）。
 */
export function projectWishDriveProfile(edges: WishDriveEdgeProjection[]): WishDriveProfile | null {
  const motivations = edges.filter((e) => e.edge_kind === "motivation")
  const arcs = edges.filter((e) => e.edge_kind === "arc")
  if (motivations.length === 0 && arcs.length === 0) return null
  const wish = motivations.map((e) => e.predicate.split("。")[0]?.trim()).filter((s): s is string => Boolean(s))
  const motive = [...new Set(motivations.map((e) => e.target_id.trim()).filter(Boolean))]
  const rawStage = arcs[0]?.predicate.trim() ?? ""
  return {
    entityId: "canon:protagonist",
    wish: wish.length > 0 ? wish : undefined,
    motive: motive.length > 0 ? motive : undefined,
    wmaAction: [],
    arcStage: (isArcStage(rawStage) ? rawStage : null) as WishDriveProfile["arcStage"],
  }
}

export function ReviewCenterView() {
  const { t } = useTranslation()
  const selectedReviewDimension = useWikiStore((s) => s.selectedReviewDimension)
  const novelMode = useWikiStore((s) => s.novelMode)
  const [storyboardOpen, setStoryboardOpen] = useState(false)
  const [storyboardTab, setStoryboardTab] = useState<StoryboardTab>("corkboard")
  const [craftOpen, setCraftOpen] = useState(false)
  const [craftTab, setCraftTab] = useState<CraftTab>("arc-workbench")
  // F8 wish-drive 数据源：切到卡文引导 tab 时懒取 motivation/arc 边（只读 batch 单 invoke；
  // 失败→空数组→WishDrive 空态，不拦面板与其余 tab；canon_* 首参一律用 project.path）。
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  // TASK-008：把本次六维审稿的真实分数喂给爽点仪表盘的六维雷达（无分数 → undefined → 空态）。
  const reviewRun = useWikiStore((s) => s.reviewRun)
  const sixDimScores = useMemo(
    () => deriveSixDimScores(reviewRun?.dimensionResults),
    [reviewRun?.dimensionResults],
  )
  const [wishEdges, setWishEdges] = useState<WishDriveEdgeProjection[] | null>(null)
  useEffect(() => {
    if (!craftOpen || craftTab !== "wish-drive" || wishEdges !== null || !projectPath) return
    let cancelled = false
    void queryCanonBatch(projectPath, [{ edge_kinds: ["motivation", "arc"] }]).then(
      (res) => {
        if (cancelled) return
        setWishEdges(
          (res.results[0] ?? []).map((e) => ({
            edge_kind: String(e.edge_kind),
            predicate: String(e.predicate ?? ""),
            target_id: String(e.target_id ?? ""),
          })),
        )
      },
      () => {
        if (!cancelled) setWishEdges([])
      },
    )
    return () => {
      cancelled = true
    }
  }, [craftOpen, craftTab, wishEdges, projectPath])
  const wishProfile = useMemo(
    () => (wishEdges === null ? null : projectWishDriveProfile(wishEdges)),
    [wishEdges],
  )
  // 第 6 块：概览条当前分区分组（复用既有 i18n 键，零新文案面）。
  const sectionLabel =
    selectedReviewDimension === "ai-review"
      ? t("reviewCenter.aiReview")
      : selectedReviewDimension === "character-report"
        ? t("reviewCenter.characterHitReport")
        : selectedReviewDimension && isSixReviewDimensionKey(selectedReviewDimension)
          ? t(`reviewCenter.dimension.${selectedReviewDimension}`)
          : t("dashboard.title")

  let content: ReactNode
  if (selectedReviewDimension === "ai-review") {
    content = <ReviewView />
  } else if (selectedReviewDimension === "character-report") {
    // F11-3：同文件硬编码收敛（editor/user-r11）：emptyMessage 走 i18n 键。
    content = <ReviewView title={t("reviewCenter.characterHitReport")} emptyMessage={t("reviewCenter.characterEmptyHint")} characterOnly />
  } else if (!selectedReviewDimension || !novelMode) {
    content = <DashboardView headerActions={<ReviewStartButton />} />
  } else if (!isSixReviewDimensionKey(selectedReviewDimension)) {
    content = <DashboardView headerActions={<ReviewStartButton />} />
  } else {
    content = (
      <ReviewView
        title={t(`reviewCenter.dimension.${selectedReviewDimension}`)}
        emptyMessage={t("reviewCenter.noResults")}
        dimensionKey={selectedReviewDimension}
      />
    )
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      {/* 第 6 块：顶部审校概览条（当前分区 + 分镜/技法快捷入口，复用浮钮开关，零新路由）。 */}
      <div
        className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs"
        data-testid="review-center-summary-strip"
        aria-label={t("reviewCenter.summaryStrip")}
      >
        <h1 className="font-medium text-xs">{t("reviewCenter.title")}</h1>
        <span aria-hidden="true" className="text-muted-foreground/60">/</span>
        <span className="truncate text-muted-foreground">{sectionLabel}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="review-center-summary-storyboard"
            onClick={() => setStoryboardOpen(true)}
            disabled={storyboardOpen}
            className="inline-flex min-h-6 items-center rounded-md border px-2 py-0.5 text-muted-foreground transition-colors hover:bg-accent disabled:cursor-default disabled:opacity-50"
          >
            {t("reviewCenter.storyboard.toggle")}
          </button>
          <button
            type="button"
            data-testid="review-center-summary-craft"
            onClick={() => setCraftOpen(true)}
            disabled={craftOpen}
            className="inline-flex min-h-6 items-center rounded-md border px-2 py-0.5 text-muted-foreground transition-colors hover:bg-accent disabled:cursor-default disabled:opacity-50"
          >
            {t("reviewCenter.craftToggle")}
          </button>
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{content}</div>
      {(!craftOpen || !storyboardOpen) && (
        <div className="absolute bottom-4 right-4 z-20 flex items-center gap-2">
          {!craftOpen && (
            <button type="button" onClick={() => setCraftOpen(true)} data-craft-toggle="true" title={t("reviewCenter.craftWorkbench")} className="flex items-center gap-1.5 rounded-full border bg-background px-3 py-2 text-xs font-medium elevation-2 transition-colors hover:bg-accent hover:text-accent-foreground">
              <Wrench className="h-4 w-4" aria-hidden="true" />
              {t("reviewCenter.craftToggle")}
            </button>
          )}
          {!storyboardOpen && (
            <button type="button" onClick={() => setStoryboardOpen(true)} data-storyboard-toggle="true" title={t("reviewCenter.storyboard.title")} className="flex items-center gap-1.5 rounded-full border bg-background px-3 py-2 text-xs font-medium elevation-2 transition-colors hover:bg-accent hover:text-accent-foreground">
              <Clapperboard className="h-4 w-4" aria-hidden="true" />
              {t("reviewCenter.storyboard.toggle")}
            </button>
          )}
        </div>
      )}
      {storyboardOpen && (
        <aside
          data-storyboard-panel="true"
          aria-label={t("reviewCenter.storyboard.title")}
          className="absolute inset-y-0 right-0 z-30 flex w-[420px] max-w-[90%] flex-col border-l bg-background elevation-3"
        >
          <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
            <div className="flex items-center gap-1">
              {STORYBOARD_TABS.map(({ key, labelKey }) => (
                <button
                  key={key}
                  type="button"
                  data-storyboard-tab={key}
                  onClick={() => setStoryboardTab(key)}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    storyboardTab === key ? "qm-selected" : "text-muted-foreground qm-hover"
                  }`}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setStoryboardOpen(false)}
              data-storyboard-close="true"
              aria-label={t("reviewCenter.storyboard.close")}
              className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-accent-foreground"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1">
            {storyboardTab === "corkboard" && <CorkboardView />}
            {storyboardTab === "plotgrid" && <PlotgridView />}
            {storyboardTab === "timeline" && <TimelineView />}
          </div>
        </aside>
      )}
      {craftOpen && (
        <aside
          data-craft-panel="true"
          aria-label={t("reviewCenter.craftWorkbench")}
          className="absolute inset-y-0 right-0 z-30 flex w-[420px] max-w-[90%] flex-col border-l bg-background elevation-3"
        >
          <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
            <div className="flex items-center gap-1">
              {CRAFT_TABS.map(({ key, labelKey }) => (
                <button
                  key={key}
                  type="button"
                  data-craft-tab={key}
                  onClick={() => setCraftTab(key)}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    craftTab === key ? "qm-selected" : "text-muted-foreground qm-hover"
                  }`}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setCraftOpen(false)}
              data-craft-close="true"
              aria-label={t("reviewCenter.closeCraft")}
              className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-accent-foreground"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1">
            {craftTab === "arc-workbench" && <ArcWorkbench />}
            {craftTab === "thrill-dashboard" && (
              <div className="flex h-full min-h-0 flex-col overflow-y-auto">
                {sixDimScores ? (
                  <div className="shrink-0 p-4 pb-0">
                    <SixDimRadarBlock scores={sixDimScores} />
                  </div>
                ) : null}
                <div className="min-h-0 flex-1">
                  <ThrillDashboard sixDimScores={sixDimScores} />
                </div>
              </div>
            )}
            {craftTab === "technique-panel" && <TechniquePanel />}
            {craftTab === "wish-drive" && <WishDrive profile={wishProfile} />}
            {craftTab === "style-radar" && (
              <StyleRadarPanel
                loader={() => (projectPath ? loadStyleRadarInput(projectPath) : Promise.resolve(null))}
              />
            )}
          </div>
        </aside>
      )}
    </div>
  )
}

function ReviewStartButton() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const reviewRun = useWikiStore((s) => s.reviewRun)
  const cancelReviewRun = useWikiStore((s) => s.cancelReviewRun)
  const isReviewing = reviewRun?.running ?? false
  const canReview = Boolean(project?.path && selectedReviewFilePath) && !isReviewing
  /** 开始审查的前置读取失败（旧实现只 console.error，界面点下去没任何反应）。 */
  const [reviewError, setReviewError] = useState("")
  // 批次二·9：点下到 reviewRun.running 之间的空窗也要有反馈（读章节 + 装配六维审查）。
  const [starting, setStarting] = useState(false)

  const handleStartReview = useCallback(() => {
    setReviewError("")
    /* v8 ignore next */
    if (!project?.path || !selectedReviewFilePath || isReviewing) return
    setStarting(true)
    void readFile(selectedReviewFilePath)
      .finally(() => setStarting(false))
      .then((content) => startSixDimensionReviewRun({
        fileContent: content,
        projectPath: project.path,
        selectedFile: selectedReviewFilePath,
        t,
      }))
      .catch((error) => {
        // 只 console.error 时点「开始审查」毫无反应；失败必须让用户看到。
        console.error("[ReviewCenterView] 读取审查章节失败:", error)
        setReviewError(
          // F11-3：去掉中文 fallback 兜底（key 中英在位：zh.json/en.json readFailed）。
          // F13：全宽冒号 → 半宽（en 面零 CJK 标点口径；zh 面渲染等价）。
          `${t("reviewCenter.readFailed")}: ${
            toErrorMessage(error)
          }`,
        )
      })
  }, [isReviewing, project?.path, selectedReviewFilePath, t])

  if (isReviewing) {
    return (
      <div className="flex flex-col items-start gap-1">
        <Button
          variant="outline"
          size="sm"
          onClick={cancelReviewRun}
          title={t("reviewCenter.cancelReview")}
        >
          {t("reviewCenter.cancelReview")}
        </Button>
        <p data-testid="review-run-status" role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {reviewRun?.dimensionProgress
            ? `${t("reviewCenter.reviewingAction")} ${reviewRun.dimensionProgress}`
            : t("reviewCenter.reviewingAction")}
        </p>
      </div>
    )
  }

  const runError = reviewError || reviewRun?.error || ""
  const done = summarizeReviewRunDone(reviewRun, runError)

  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        variant="outline"
        size="sm"
        onClick={handleStartReview}
        disabled={!canReview || starting}
        aria-busy={starting || undefined}
        // F11-3：同文件硬编码收敛（editor/user-r11）：title 走 i18n 键。
        title={selectedReviewFilePath ? undefined : t("reviewCenter.selectChapterFirst")}
      >
        {t("reviewCenter.startReview")}
      </Button>
      {starting ? (
        <p data-testid="review-run-status" role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {t("reviewCenter.preparingReview", { defaultValue: "正在读取章节并准备审稿…" })}
        </p>
      ) : null}
      {!selectedReviewFilePath && project?.path ? (
        <p data-testid="review-start-hint" className="text-xs text-muted-foreground">
          {t("reviewCenter.selectChapterFirst")}
        </p>
      ) : null}
      {runError ? (
        <p data-testid="review-start-error" role="alert" className="text-xs text-destructive">
          {runError}
          {canReview ? (
            <span className="block">{t("reviewCenter.retryHint", { defaultValue: "可再次点「开始审稿」重试" })}</span>
          ) : null}
        </p>
      ) : null}
      {done !== null ? (
        <p data-testid="review-run-done" role="status" className="text-xs text-success-foreground">
          {done.count > 0
            ? t("reviewCenter.reviewDone", { defaultValue: "审稿完成，共 {{count}} 条结果，见下方列表", count: done.count })
            : t("reviewCenter.reviewDoneEmpty", { defaultValue: "审稿完成，没有发现需要处理的问题" })}
        </p>
      ) : null}
    </div>
  )
}
