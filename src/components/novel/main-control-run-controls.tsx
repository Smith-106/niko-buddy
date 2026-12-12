import type { TFunction } from "i18next"
import { CircleAlert, Flame, Loader2, Play, Sparkles, Square, Wand2 } from "lucide-react"
import type { MainControlStep } from "@/lib/novel/control-plane"
import { cn } from "@/lib/utils"
import { MainControlAutonomyBar } from "./main-control-autonomy-bar"
import type { MainControlTab } from "./main-control-handoff"
import {
  PLAN_BLUEPRINT_NOTICE_KEYS,
  TRACE_SNAPSHOT_ISSUE_KEYS,
  formatPlanSavedAt,
  type PlanBlueprintNotice,
  type TraceReplay,
} from "./main-control-view-helpers"

export function MainControlHeaderAndTabs({
  tab,
  setTab,
  t,
}: {
  tab: MainControlTab
  setTab: (next: MainControlTab) => void
  t: TFunction
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-5 w-5 text-primary" />
          <h1 className="text-base font-semibold">{t("mainControl.title")}</h1>
          <span className="text-xs text-muted-foreground">{t("mainControl.subtitle")}</span>
        </div>
        <MainControlAutonomyBar />
      </div>
      <div
        className="flex items-center gap-1"
        role="tablist"
        aria-label={t("mainControl.tabsLabel")}
        data-testid="main-control-tabs"
      >
        {(
          [
            { key: "run", labelKey: "mainControl.tabRun" },
            { key: "drafts", labelKey: "mainControl.tabDrafts" },
            { key: "context", labelKey: "mainControl.tabContext" },
            { key: "live", labelKey: "mainControl.tabLive" },
          ] as const
        ).map((item, idx, list) => (
          <button
            key={item.key}
            id={`main-control-tab-${item.key}`}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            aria-controls={`main-control-panel-${item.key}`}
            tabIndex={tab === item.key ? 0 : -1}
            data-testid={`main-control-tab-${item.key}`}
            onClick={() => setTab(item.key)}
            onKeyDown={(event) => {
              let nextIndex: number | null = null
              if (event.key === "ArrowRight") nextIndex = (idx + 1) % list.length
              else if (event.key === "ArrowLeft") nextIndex = (idx - 1 + list.length) % list.length
              else if (event.key === "Home") nextIndex = 0
              else if (event.key === "End") nextIndex = list.length - 1
              if (nextIndex === null) return
              event.preventDefault()
              const targetTab = list[nextIndex]
              setTab(targetTab.key)
              document.getElementById(`main-control-tab-${targetTab.key}`)?.focus()
            }}
            className={cn(
              "h-7 rounded-md border px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              tab === item.key
                ? "border-primary bg-primary font-medium text-primary-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </div>
    </>
  )
}

export function MainControlGoalEditor(props: {
  goal: string
  goalFromReplay: boolean
  confirmReplayGoal: boolean
  applyGoal: (value: string) => void
  setGoalSource: (src: "chapter-draft-handoff" | "user-input") => void
  setGoalFromReplay: (v: boolean) => void
  setConfirmReplayGoal: (v: boolean) => void
  onConfirmReplay: () => void
  t: TFunction
}) {
  const {
    goal, goalFromReplay, confirmReplayGoal, applyGoal,
    setGoalSource, setGoalFromReplay, setConfirmReplayGoal, onConfirmReplay, t,
  } = props
  return (
    <>
      <label className="text-xs font-medium text-muted-foreground" htmlFor="main-control-goal">
        {t("mainControl.goalLabel")}
      </label>
      <textarea
        id="main-control-goal"
        value={goal}
        onChange={(e) => {
          applyGoal(e.target.value)
          // RV-12：用户亲手改过——来源立刻变回 user-input，回填标记与二次确认一起失效。
          setGoalSource("user-input")
          setGoalFromReplay(false)
          setConfirmReplayGoal(false)
        }}
        placeholder={t("mainControl.goalPlaceholder")}
        data-testid="main-control-goal"
        rows={3}
        className="resize-y rounded-md border bg-transparent px-2 py-1 text-sm"
      />
      {/* RV-12：回填进可执行输入框的旧目标必须可识别（否则误点「开始执行」= 重跑旧目标，
          而写章目标现在会被门控武装 → 直接触发整章生成）。 */}
      {goalFromReplay ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs"
          data-testid="main-control-goal-replay"
        >
          <span className="font-medium text-warning-foreground">{t("mainControl.goalReplayBadge")}</span>
          <span className="text-muted-foreground">{t("mainControl.goalReplayHint")}</span>
          <button
            type="button"
            onClick={() => {
              applyGoal("")
              setGoalFromReplay(false)
              setConfirmReplayGoal(false)
            }}
            data-testid="main-control-goal-replay-clear"
            className="ml-auto flex h-6 items-center rounded-md border px-2 text-xs"
          >
            {t("mainControl.goalReplayClear")}
          </button>
        </div>
      ) : null}
      {/* RV-12：以回填目标执行需要二次确认（确认按钮是唯一入口，不是重试同一个按钮）。 */}
      {confirmReplayGoal ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs"
          data-testid="main-control-goal-replay-confirm"
        >
          <span className="font-medium text-warning-foreground">{t("mainControl.goalReplayConfirmHint")}</span>
          <button
            type="button"
            onClick={onConfirmReplay}
            data-testid="main-control-goal-replay-confirm-run"
            className="flex h-6 items-center rounded-md border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground"
          >
            {t("mainControl.goalReplayConfirmRun")}
          </button>
          <button
            type="button"
            onClick={() => setConfirmReplayGoal(false)}
            data-testid="main-control-goal-replay-confirm-cancel"
            className="flex h-6 items-center rounded-md border px-2 text-xs"
          >
            {t("mainControl.goalReplayConfirmCancel")}
          </button>
        </div>
      ) : null}
    </>
  )
}

export function MainControlActionBar(props: {
  running: boolean
  deepRunning: boolean
  hasPendingApproval: boolean
  busyApprovalCallId: string | null
  goal: string
  novelMode: boolean
  chapterTargetChars: number
  activeStartAt: number | null
  elapsedSecs: number
  runningStep: MainControlStep | undefined
  steps: MainControlStep[]
  doneCount: number
  onStop: () => void
  onStart: () => void
  onStartDeep: () => void
  onOpenHeatmap: () => void
  t: TFunction
}) {
  const {
    running, deepRunning, hasPendingApproval, busyApprovalCallId, goal,
    novelMode, chapterTargetChars, activeStartAt, elapsedSecs, runningStep,
    steps, doneCount, onStop, onStart, onStartDeep, onOpenHeatmap, t,
  } = props
  return (
    <div className="flex items-center gap-2">
      {running || deepRunning || hasPendingApproval || busyApprovalCallId !== null ? (
        <button
          type="button"
          onClick={onStop}
          data-testid="main-control-stop"
          className="flex h-7 items-center gap-1 rounded-md border px-2 text-xs"
        >
          <Square className="h-3 w-3" />
          {t("mainControl.stop")}
        </button>
      ) : (
        <button
          type="button"
          onClick={onStart}
          data-testid="main-control-run"
          className={cn(
            "flex h-7 items-center gap-1 rounded-md border px-2 text-xs",
            goal.trim()
              ? "border-primary bg-primary font-medium text-primary-foreground hover:bg-primary/90"
              : "text-muted-foreground",
          )}
        >
          <Play className="h-3 w-3" />
          {t("mainControl.run")}
        </button>
      )}
      {/* R03=a（TASK-008）：显式「跑深章」入口。主控管跑（DEC-01=A），不依赖模型自觉调用工具。 */}
      {novelMode ? (
        <button
          type="button"
          onClick={onStartDeep}
          disabled={deepRunning || running || busyApprovalCallId !== null}
          title={t("mainControl.deepChapterHint", { chars: chapterTargetChars })}
          data-testid="main-control-deep-run"
          className={cn(
            "flex h-7 items-center gap-1 rounded-md border px-2 text-xs",
            deepRunning || running
              ? "text-muted-foreground opacity-60 disabled:cursor-not-allowed"
              : "border-primary/60 text-primary hover:bg-accent",
          )}
        >
          {deepRunning ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wand2 className="h-3 w-3" />}
          {deepRunning ? t("mainControl.deepChapterRunning") : t("mainControl.deepChapterRun")}
        </button>
      ) : null}
      {running ? (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t("mainControl.running")}
        </span>
      ) : null}
      {activeStartAt ? (
        <span className="text-xs text-muted-foreground tabular-nums" data-testid="main-control-elapsed">
          {t("mainControl.elapsed", { secs: elapsedSecs })}
          {runningStep ? ` · ${runningStep.name}` : ""}
          {steps.length > 0 ? ` · ${doneCount}/${steps.length}` : ""}
        </span>
      ) : null}
      <button
        type="button"
        onClick={onOpenHeatmap}
        data-testid="main-control-heatmap"
        className="ml-auto flex h-7 items-center gap-1 rounded-md border px-2 text-xs text-muted-foreground"
      >
        <Flame className="h-3 w-3" />
        {t("mainControl.viewHeatmap")}
      </button>
    </div>
  )
}

export function MainControlStatusNotices(props: {
  displayError: string | null
  planBlueprintNotice: PlanBlueprintNotice | null
  running: boolean
  deepRunning: boolean
  displayCancelledAt: number | null
  hitMaxRounds?: boolean
  maxRounds?: number
  onContinueMaxRounds?: () => void
  stuck: boolean
  stuckTimeout: boolean
  stuckLabel: string
  stuckSeconds: number
  replay: TraceReplay
  t: TFunction
}) {
  const {
    displayError, planBlueprintNotice, running, deepRunning, displayCancelledAt,
    hitMaxRounds, maxRounds, onContinueMaxRounds,
    stuck, stuckTimeout, stuckLabel, stuckSeconds, replay, t,
  } = props
  return (
    <>
      {displayError ? (
        <p role="alert" className="flex items-center gap-1 text-xs text-destructive" data-testid="main-control-error">
          <CircleAlert className="h-3 w-3" />
          {displayError}
        </p>
      ) : null}
      {hitMaxRounds && !running && !deepRunning && onContinueMaxRounds ? (
        <div
          role="status"
          data-testid="main-control-max-rounds-banner"
          className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-xs"
        >
          <CircleAlert className="h-3.5 w-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
          <span className="text-warning-foreground">
            {t("mainControl.maxRoundsReachedHint", { rounds: maxRounds ?? 24 })}
          </span>
          <button
            type="button"
            onClick={onContinueMaxRounds}
            data-testid="main-control-continue-max-rounds"
            className="ml-auto flex h-6 items-center gap-1 rounded-md border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Play className="h-3 w-3" aria-hidden="true" />
            <span>{t("mainControl.continueMaxRounds", { rounds: maxRounds ?? 24 })}</span>
          </button>
        </div>
      ) : null}
      {/* RVF-08：有计划就中性标识一句；没有则不提示（首跑没计划是正常态，不是异常）。 */}
      {planBlueprintNotice ? (
        <p
          role="status"
          className="flex items-center gap-1 text-xs text-muted-foreground"
          data-testid="main-control-plan-blueprint-notice"
        >
          <CircleAlert className="h-3 w-3" />
          {t(PLAN_BLUEPRINT_NOTICE_KEYS[planBlueprintNotice.source], {
            chapter: planBlueprintNotice.chapter,
            time: formatPlanSavedAt(
              planBlueprintNotice.savedAt,
              t("mainControl.planBlueprintTimeUnknown"),
            ),
          })}
        </p>
      ) : null}
      {!running && !deepRunning && displayCancelledAt && !displayError ? (
        <p role="status" className="flex items-center gap-1 text-xs text-warning-foreground" data-testid="main-control-cancelled">
          <Square className="h-3 w-3" />
          {t("mainControl.cancelled", {
            time: new Date(displayCancelledAt).toLocaleTimeString("zh-CN", { hour12: false }),
          })}
        </p>
      ) : null}
      {stuck ? (
        <p role="status" className="flex items-center gap-1 text-xs text-warning-foreground" data-testid="main-control-stuck">
          <CircleAlert className="h-3 w-3" />
          {stuckTimeout
            ? t("mainControl.timeoutHint", { step: stuckLabel })
            : t("mainControl.stuckHint", { step: stuckLabel, secs: stuckSeconds })}
        </p>
      ) : null}
      {/* RV-06：快照读坏了就说读坏了（带原因）——不得落成「还没跑过」。 */}
      {replay.status === "corrupt" ? (
        <p role="alert" className="flex items-center gap-1 text-xs text-destructive" data-testid="main-control-trace-corrupt">
          <CircleAlert className="h-3 w-3" />
          {t("mainControl.traceCorrupt", { reason: t(TRACE_SNAPSHOT_ISSUE_KEYS[replay.reason]) })}
        </p>
      ) : null}
    </>
  )
}

export function MainControlOptInToggles(props: {
  disabled: boolean
  enableProjectLifecycleTools: boolean
  onChangeProjectLifecycleTools: (next: boolean) => void
  enableAntigravitySubagentTool: boolean
  onChangeAntigravitySubagentTool: (next: boolean) => void
  enableUserMcpTools: boolean
  onChangeUserMcpTools: (next: boolean) => void
  t: (key: string) => string
}) {
  const {
    disabled,
    enableProjectLifecycleTools,
    onChangeProjectLifecycleTools,
    enableAntigravitySubagentTool,
    onChangeAntigravitySubagentTool,
    enableUserMcpTools,
    onChangeUserMcpTools,
    t,
  } = props
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
      <label
        className="flex min-h-6 cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
        data-testid="main-control-project-lifecycle-optin"
      >
        <input
          type="checkbox"
          checked={enableProjectLifecycleTools}
          disabled={disabled}
          onChange={(e) => onChangeProjectLifecycleTools(e.target.checked)}
          data-testid="main-control-project-lifecycle-toggle"
          className="h-3.5 w-3.5 rounded border-border"
        />
        <span>{t("mainControl.projectLifecycleOptIn")}</span>
      </label>
      <label
        className="flex min-h-6 cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
        data-testid="main-control-antigravity-subagent-optin"
      >
        <input
          type="checkbox"
          checked={enableAntigravitySubagentTool}
          disabled={disabled}
          onChange={(e) => onChangeAntigravitySubagentTool(e.target.checked)}
          data-testid="main-control-antigravity-subagent-toggle"
          className="h-3.5 w-3.5 rounded border-border"
        />
        <span>{t("mainControl.antigravitySubagentOptIn")}</span>
      </label>
      <label
        className="flex min-h-6 cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
        data-testid="main-control-user-mcp-optin"
      >
        <input
          type="checkbox"
          checked={enableUserMcpTools}
          disabled={disabled}
          onChange={(e) => onChangeUserMcpTools(e.target.checked)}
          data-testid="main-control-user-mcp-toggle"
          className="h-3.5 w-3.5 rounded border-border"
        />
        <span>{t("mainControl.userMcpToolsOptIn")}</span>
      </label>
    </div>
  )
}
