import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { CircleAlert, Flame, Loader2, Play, Square, Sparkles, Wand2 } from "lucide-react"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { buildTraceEntries, invalidateChapterCache } from "@/lib/novel"
import type { MainControlResult, MainControlStep, MainControlTraceActivity, TraceEntry } from "@/lib/novel/control-plane"
import { useWikiStore } from "@/stores/wiki-store"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import type { AgentActivityEvent } from "@/lib/agent/types"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { cn } from "@/lib/utils"
import { AntigravitySnapshotIngestDialog } from "./antigravity-snapshot-ingest-dialog"
import { MainControlAutonomyBar } from "./main-control-autonomy-bar"
import { MainControlSettingsBlock } from "./main-control-settings-block"
import { MainControlStepsBlock } from "./main-control-steps-block"
import { PipelineMotionView } from "./pipeline-motion-view"
import {
  clearMainControlGoalHandoff,
  clearMainControlTabHandoff,
  peekMainControlGoalHandoff,
  peekMainControlTabHandoff,
  type MainControlTab,
} from "./main-control-handoff"
import {
  PLAN_BLUEPRINT_NOTICE_KEYS,
  TRACE_SNAPSHOT_ISSUE_KEYS,
  formatPlanSavedAt,
  parseChapterNumber,
  type DisplayActivity,
  type PlanBlueprintNotice,
  type TraceReplay,
} from "./main-control-view-helpers"
import { useMainControlRunActions } from "./use-main-control-run-actions"
import { useMainControlDeepOutput } from "./use-main-control-deep-output"
import { MainControlDeepOutputCard } from "./main-control-deep-output-card"
import { MainControlRunPanels } from "./main-control-run-panels"

export interface MainControlViewProps {
  /** 项目 id（与其它视图签名一致；路径取 store 里的 project.path）。 */
  projectId?: string
  /** W3-4：是否启用确认式项目生命周期工具（默认 false，需显式 opt-in）。 */
  enableProjectLifecycleTools?: boolean
  /** 是否启用受控 Antigravity (`agy -p`) 子智能体委托工具（默认 false，需显式 opt-in）。 */
  enableAntigravitySubagentTool?: boolean
  /** A-10：是否注入用户配置的 MCP 工具（默认读 novelConfig.enableUserMcpTools === true）。 */
  enableUserMcpTools?: boolean
}

function useOptInFlag(controlled?: boolean): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState(() => Boolean(controlled))
  useEffect(() => {
    if (controlled !== undefined) {
      setValue(controlled)
    }
  }, [controlled])
  return [value, setValue]
}

/**
 * 主控 Agent 面板（阶段 1）：一句话目标 → 只读工具收集上下文 → 产出草稿。
 *
 * 正式正文不会被直写：写工具走 draftMode，草稿仍需在草稿区确认后才进正式库。
 * 运行轨迹同时进入热力图 session log（`recordModuleHit`）。
 */
export function MainControlView(props: MainControlViewProps = {}) {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const [enableProjectLifecycleTools, setEnableProjectLifecycleTools] = useOptInFlag(props.enableProjectLifecycleTools)
  const [enableAntigravitySubagentTool, setEnableAntigravitySubagentTool] = useOptInFlag(props.enableAntigravitySubagentTool)
  const [enableUserMcpTools, setEnableUserMcpTools] = useOptInFlag(props.enableUserMcpTools ?? (novelConfig.enableUserMcpTools === true))
  const novelMode = useWikiStore((s) => s.novelMode)
  const offlineMode = useWikiStore((s) => s.offlineMode)
  // F16：采纳块要拿到「当前打开的文件」，否则「同书同名复用当前章」分支恒不可达
  // （与 writing-workspace.tsx → chapter-draft-dock.tsx 同一数据源，语义对齐）。
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const fileTree = useWikiStore((s) => s.fileTree ?? [])
  // 工作流强度：全局单键（D1=A），由 composition-root 在打开项目时载入 store；
  // R-02：绝不硬编码默认档，否则设置改了主控仍跑 standard。
  const aiWorkflowMode = useWikiStore((s) => s.aiWorkflowMode)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const [snapshotIngestOpen, setSnapshotIngestOpen] = useState(false)
  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const prevProjectPathRef = useRef(projectPath)
  const lastActiveProjectPathRef = useRef(projectPath)
  const activeApprovalToolRef = useRef<string | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])
  // P0-04：深章运行态/产出/阶段活动放纯内存 Store，同项目切页保活，换项目立即 abort 并清零。
  const deepRunning = useMainControlRuntimeStore((s) => s.deepRunning)
  const deepOutput = useMainControlRuntimeStore((s) => s.deepOutput)
  const deepChapterNumber = useMainControlRuntimeStore((s) => s.deepChapterNumber)
  const deepStartAt = useMainControlRuntimeStore((s) => s.deepStartAt)
  const deepError = useMainControlRuntimeStore((s) => s.deepError)
  const deepCancelledAt = useMainControlRuntimeStore((s) => s.deepCancelledAt)
  const deepActivities = useMainControlRuntimeStore((s) => s.deepActivities)
  const deepSavedDraftId = useMainControlRuntimeStore((s) => s.deepSavedDraftId)
  const deepAutoSaveError = useMainControlRuntimeStore((s) => s.deepAutoSaveError)
  const handleDraftAdopted = useCallback(
    (formalChapterPath: string) => {
      if (!mountedRef.current) return
      setSelectedFile?.(normalizePath(formalChapterPath))
      const targetRoot = projectPathRef.current.trim()
      if (!targetRoot) return
      invalidateChapterCache(targetRoot)
      void refreshAdoptedProjectFileTree({
        targetRoot,
        getActiveProjectPath: () => projectPathRef.current,
        isMounted: () => mountedRef.current,
        setFileTree,
        isDesktop: isTauri,
      })
    },
    [setFileTree, setSelectedFile],
  )
  const [deepSavingDraft, setDeepSavingDraft] = useState(false)
  const [deepSaveNote, setDeepSaveNote] = useState<{ text: string; isError: boolean } | null>(null)
  const [deepCopyNote, setDeepCopyNote] = useState<string | null>(null)
  const [deepGatesOpen, setDeepGatesOpen] = useState(false)
  // 章节页「生成本章草稿」交接的目标只预填，不自动执行（批次二·8）。
  const [goal, setGoal] = useState(() => peekMainControlGoalHandoff() ?? "")
  /**
   * 目标来源（结构化信号，RV-10 装配用；RV-12 的可识别性靠它）。
   *
   * 只认「交接那一刻的客观事实」：挂载时 `peekMainControlGoalHandoff()` 有值 = 章节页草稿
   * 交接；其余（含用户手输、回放回填）= user-input。绝不用文本正则推断意图。
   */
  const [goalSource, setGoalSource] = useState<"chapter-draft-handoff" | "user-input">(() =>
    peekMainControlGoalHandoff() ? "chapter-draft-handoff" : "user-input",
  )
  // RV-12：目标是从「上次运行快照」回填的（不是用户这次输入的）。
  const [goalFromReplay, setGoalFromReplay] = useState(false)
  // RV-12：以回填目标执行必须二次确认（误点「开始执行」= 重跑旧目标）。
  const [confirmReplayGoal, setConfirmReplayGoal] = useState(false)
  // 目标最新值的 ref：回放 effect 是挂载时的一次性异步回调，不能靠闭包里的 goal 判断
  // 「用户这会儿到底输了没有」（否则要么漏判、要么把 goal 塞进 deps 导致每敲一个字重读磁盘）。
  const goalRef = useRef(goal)
  const applyGoal = useCallback((value: string) => {
    goalRef.current = value
    setGoal(value)
  }, [])
  useEffect(() => {
    clearMainControlGoalHandoff()
    clearMainControlTabHandoff()
  }, [])
  const [steps, setSteps] = useState<MainControlStep[]>([])
  const stepsRef = useRef<MainControlStep[]>([])
  const [result, setResult] = useState<MainControlResult | null>(null)
  const resultRef = useRef<MainControlResult | null>(null)
  const resultProjectPathRef = useRef<string | null>(null)
  const runGoalRef = useRef("")
  const [running, setRunning] = useState(false)
  const [busyApprovalCallId, setBusyApprovalCallId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cancelledAt, setCancelledAt] = useState<number | null>(null)
  // 页内分层（IA：跑流程 / 收草稿 / 本章上下文分开，不再上下堆一屏；只切换展示，不碰执行语义）。
  // 批次三·12：AI 实况并入主控，作为第四个页签（独立页路由保留给旧深链）。
  const [tab, setTab] = useState<MainControlTab>(() => peekMainControlTabHandoff() ?? "run")
  // 管线动态：默认展开实况拓扑，开始运行自动展开，无需等磁盘轮询。
  const [motionOpen, setMotionOpen] = useState(true)
  // PAT-U5（ISS-20260712-006 batch-2）：折叠触发点补 aria-controls + region。
  const motionPanelId = useId()
  // 运行起点（已运行秒数展示用；10s 心跳 tick 驱动重渲染，无假进度条）。
  const [runStartAt, setRunStartAt] = useState<number | null>(null)
  // 心跳 tick：运行时每 10 秒重渲染一次，用于卡住/超时提示（不碰主链计时）。
  const [tick, setTick] = useState(0)

  useEffect(() => {
    // RV-13：深章也要心跳——跑几十分钟期间必须有「慢 vs 死了」的可观测判定。
    if (!running && !deepRunning) return
    const timer = setInterval(() => setTick((v) => v + 1), 10_000)
    return () => clearInterval(timer)
  }, [running, deepRunning])
  const [trace, setTrace] = useState<TraceEntry[]>([])
  const [expanded, setExpanded] = useState<string[]>([])
  // 回放：上次运行的轨迹快照（读回端唯一真源，字段见 TraceReplay）。
  const [replay, setReplay] = useState<TraceReplay>({ status: "idle" })
  /**
   * RVF-08 + RVF-01③：本次运行「带了计划吗」的中性标识（null = 不展示任何提示）。
   *
   * 旧实现把「有章号但没有计划文件」渲染成一条带警告图标的灰字——而任何一章**第一次**
   * 运行必然没有计划文件，于是正常态被呈现成异常；反过来，计划真被注入时 UI 零提示。
   * 现在按事实只保留一种展示：
   *   - 没有历史计划 → 不提示（首跑是正常态，不是异常）；
   *   - 读到计划 → 一条中性标识（`data-testid="main-control-plan-blueprint-notice"`），
   *     措辞由记录里的 source 决定：model（模型自拟）绝不说「已确认」。
   */
  const [planBlueprintNotice, setPlanBlueprintNotice] = useState<PlanBlueprintNotice | null>(null)
  // RV-002 ②：运行结束后才发生的观测（记忆回填）也要进同一个 activities 列表。
  const [extraActivities, setExtraActivities] = useState<AgentActivityEvent[]>([])
  const abortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const switchedProject = prevProjectPathRef.current !== projectPath
    prevProjectPathRef.current = projectPath
    const switchedBetweenProjects =
      lastActiveProjectPathRef.current !== "" &&
      projectPath !== "" &&
      lastActiveProjectPathRef.current !== projectPath
    if (projectPath !== "") {
      lastActiveProjectPathRef.current = projectPath
    }
    useMainControlRuntimeStore.getState().syncProject(projectPath)
    setSnapshotIngestOpen(false)
    if (!switchedProject) return
    const isProjectSwitchApproval =
      activeApprovalToolRef.current === "project_switch" ||
      activeApprovalToolRef.current === "project_create"
    if (!isProjectSwitchApproval) {
      abortRef.current?.abort()
      abortRef.current = null
      setRunning(false)
      setBusyApprovalCallId(null)
      setRunStartAt(null)
    }
    stepsRef.current = []
    resultRef.current = null
    resultProjectPathRef.current = null
    runGoalRef.current = ""
    setSteps([])
    setResult(null)
    setTrace([])
    setReplay({ status: "idle" })
    setExtraActivities([])
    setError(null)
    setCancelledAt(null)
    setPlanBlueprintNotice(null)
    setExpanded([])
    setDeepSavingDraft(false)
    setDeepSaveNote(null)
    setDeepCopyNote(null)
    setDeepGatesOpen(false)
    if (switchedBetweenProjects) {
      applyGoal("")
      setGoalSource("user-input")
      setGoalFromReplay(false)
      setConfirmReplayGoal(false)
    }
  }, [applyGoal, projectPath])

  /**
   * 当前章节：优先「已打开的文件」（与采纳块同一数据源 selectedFile），
   * 否则从目标文本里认「第N章」。认不出就不传（章号是可选输入，不猜）。
   */
  const currentChapterNumber = useMemo(
    () =>
      parseChapterNumber(selectedFile?.split(/[\\/]/).pop() ?? "") ?? parseChapterNumber(goal),
    [selectedFile, goal],
  )

  // 运行中实况轨迹：steps 派生（无需等磁盘轮询）；空闲时沿用磁盘快照。
  const liveTrace = useMemo(() => buildTraceEntries(steps), [steps])
  // D5=A：阶段过程事件独立通道（缺失即空数组，不伪造）。
  const runActivities = useMemo(() => result?.activities ?? [], [result])
  // 同一条通道的三个来源：本次 Agent 运行 + 内存保活的深章阶段产出 + 采纳后回填（ingest）。
  const liveActivities = useMemo(
    () =>
      deepActivities.length > 0 || extraActivities.length > 0
        ? [...runActivities, ...deepActivities, ...extraActivities]
        : runActivities,
    [runActivities, deepActivities, extraActivities],
  )
  /**
   * 回放快照（展示用）。
   *
   * 本次运行一旦开始/已有结果，回放就完全不参与展示：旧快照绝不能冒充当前状态
   * （否则读回反而制造新的误导）。运行中也不参与（防磁盘读回在运行窗口内晚到）。
   */
  const replaySnapshot = !result && !running && replay.status === "ready" ? replay.snapshot : null
  // 本次运行优先；没有本次运行时才回落到快照投影（不再丢弃 activities 字段）。
  const displayActivities = useMemo<DisplayActivity[]>(() => {
    if (liveActivities.length > 0) {
      return liveActivities.map((activity) => ({
        key: activity.id,
        kind: activity.kind,
        title: activity.title,
        content: activity.content,
      }))
    }
    return (replaySnapshot?.activities ?? []).map((activity: MainControlTraceActivity, index: number) => ({
      key: `replay:${index}`,
      kind: activity.kind,
      title: activity.title,
      // 快照只存 240 字摘要（R-08 体积纪律），回放里就只展示摘要，不假装是全文。
      content: activity.summary,
    }))
  }, [liveActivities, replaySnapshot])
  // 结论块：本次运行优先，其次读回的快照（ok / stopReason / roundsUsed / finalText 都可观测）。
  const finalText = result?.finalText || replaySnapshot?.finalText || ""
  const finalRoundsUsed = result?.roundsUsed ?? replaySnapshot?.roundsUsed ?? 0
  /**
   * 空态文案键：四种「空」各说各的（RV-06）。
   * 没有快照 / 快照损坏 / 快照在但那次没有事件 / 本次运行没有事件——同一句话就是假空态。
   */
  const activitiesEmptyKey = replaySnapshot
    ? "mainControl.activitiesEmptySnapshot"
    : replay.status === "corrupt"
      ? "mainControl.activitiesCorruptEmpty"
      : "mainControl.activitiesEmpty"
  const traceEmptyKey = replaySnapshot
    ? "mainControl.traceEmptySnapshot"
    : replay.status === "corrupt"
      ? "mainControl.traceCorruptEmpty"
      : "mainControl.traceEmpty"
  /**
   * RV-06：ok 三态渲染——true 成功 / false 未成功 / undefined 未知。
   * 不得对 undefined 取假值渲染成「上次运行未成功」：那是把「没记录」说成「失败」。
   */
  const replayVerdictKey = replaySnapshot
    ? replaySnapshot.ok === true
      ? "mainControl.replayOk"
      : replaySnapshot.ok === false
        ? "mainControl.replayFailed"
        : "mainControl.replayOkUnknown"
    : null
  const replayVerdictTone =
    replaySnapshot?.ok === true
      ? "text-success"
      : replaySnapshot?.ok === false
        ? "text-warning-foreground"
        : "text-muted-foreground"


  const { start, handleApproveStep, handleRejectStep, stop } = useMainControlRunActions({
    abortRef,
    activeApprovalToolRef,
    aiWorkflowMode,
    applyGoal,
    bumpDataVersion,
    busyApprovalCallId,
    currentChapterNumber,
    deepActivities,
    deepRunning,
    enableAntigravitySubagentTool,
    enableProjectLifecycleTools,
    enableUserMcpTools,
    extraActivities,
    goal,
    goalFromReplay,
    goalRef,
    goalSource,
    liveActivities,
    llmConfig,
    mountedRef,
    novelConfig,
    novelMode,
    offlineMode,
    projectPath,
    projectPathRef,
    result,
    resultProjectPathRef,
    resultRef,
    runGoalRef,
    running,
    setBusyApprovalCallId,
    setCancelledAt,
    setConfirmReplayGoal,
    setError,
    setExtraActivities,
    setGoalFromReplay,
    setMotionOpen,
    setPlanBlueprintNotice,
    setReplay,
    setResult,
    setRunStartAt,
    setRunning,
    setSteps,
    setTrace,
    stepsRef,
    t,
  })

  const { startDeepChapter, handleSaveDeepOutputToDrafts, handleCopyDeepOutput } = useMainControlDeepOutput({
    bumpDataVersion,
    busyApprovalCallId,
    currentChapterNumber,
    deepChapterNumber,
    deepOutput,
    deepRunning,
    deepSavedDraftId,
    deepSavingDraft,
    goal,
    goalRef,
    llmConfig,
    mountedRef,
    novelConfig,
    projectPath,
    projectPathRef,
    running,
    setCancelledAt,
    setDeepCopyNote,
    setDeepGatesOpen,
    setDeepSaveNote,
    setDeepSavingDraft,
    setError,
    t,
  })

  // 卡住/超时：正在跑的那一步 90 秒无返回提示卡住5 分钟建议中止（只读判断不动执行）。
  void tick
  const stuckStep = running
    ? steps.find((s) => s.status === "running" && Date.now() - s.at > 90_000)
    : undefined
  const stuckSecs = stuckStep ? Math.floor((Date.now() - stuckStep.at) / 1000) : 0
  /**
   * RV-13：深章入口的「最近一次进展」时间戳。
   *
   * 深章跑一次可能几十分钟，期间只有按钮 spinner——用户无法分辨「慢」与「死了」。
   * 深章没有 MainControlStep（不走工具循环），它唯一的进展信号是 activities 通道
   * （onThinking / 共识轨迹），因此以「起点与最近一条 activity 时间戳的最大值」为基准，
   * 沿用门控路径同一套 90s / 5min 阈值，不另立第二套判定。
   */
  const deepLastProgressAt = useMemo(() => {
    if (!deepRunning) return null
    let latest = deepStartAt
    for (const activity of liveActivities) {
      if (latest === null || activity.timestamp > latest) latest = activity.timestamp
    }
    return latest
  }, [deepRunning, deepStartAt, liveActivities])
  const deepStuckSecs =
    deepLastProgressAt !== null ? Math.max(Math.floor((Date.now() - deepLastProgressAt) / 1000), 0) : 0
  const deepStuck = deepRunning && deepLastProgressAt !== null && deepStuckSecs > 90
  // 两种卡住共用一条提示（同一阈值、同一措辞）；区别只在「在等哪个东西」。
  const stuckLabel = stuckStep ? stuckStep.name : t("mainControl.deepChapterStepLabel")
  const stuck = stuckStep !== undefined || deepStuck
  const stuckSeconds = stuckStep ? stuckSecs : deepStuckSecs
  const stuckTimeout = stuckSeconds >= 300
  // 运行摘要（诚实反馈：已运行秒 + 当前步骤 + 完成计数，无百分比假进度）。
  const hasPendingApproval = steps.some((s) => s.status === "approval_required")
  const runningStep = running ? [...steps].reverse().find((s) => s.status === "running") : undefined
  const doneCount = steps.filter((s) => s.status !== "running" && s.status !== "approval_required").length
  // RV-13：深章也算「在跑」——已运行秒数同样要有（否则几十分钟里只有 spinner）。
  const activeStartAt = running ? runStartAt : deepRunning ? deepStartAt : null
  const elapsedSecs = activeStartAt ? Math.max(Math.floor((Date.now() - activeStartAt) / 1000), 0) : 0
  const displayError = error ?? deepError
  const displayCancelledAt = cancelledAt ?? deepCancelledAt
  const displayDeepChapter = deepChapterNumber ?? currentChapterNumber

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" data-testid="main-control-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">{t("mainControl.title")}</h2>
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

      <div
        role="tabpanel"
        id={`main-control-panel-${tab}`}
        aria-labelledby={`main-control-tab-${tab}`}
        className="flex flex-col gap-3"
      >
      {tab === "run" && (
      <div className="flex flex-col gap-2 rounded-lg border p-2">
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
              onClick={() => void start({ confirmedReplayGoal: true })}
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
        <div className="flex items-center gap-2">
          {running || deepRunning || hasPendingApproval || busyApprovalCallId !== null ? (
            <button
              type="button"
              onClick={stop}
              data-testid="main-control-stop"
              className="flex h-7 items-center gap-1 rounded-md border px-2 text-xs"
            >
              <Square className="h-3 w-3" />
              {t("mainControl.stop")}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void start()}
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
              onClick={() => void startDeepChapter()}
              disabled={deepRunning || running || busyApprovalCallId !== null}
              title={t("mainControl.deepChapterHint", { chars: novelConfig.chapterTargetChars })}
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
            onClick={() => setActiveView("moduleHeatmap")}
            data-testid="main-control-heatmap"
            className="ml-auto flex h-7 items-center gap-1 rounded-md border px-2 text-xs text-muted-foreground"
          >
            <Flame className="h-3 w-3" />
            {t("mainControl.viewHeatmap")}
          </button>
        </div>
        {displayError ? (
          <p role="alert" className="flex items-center gap-1 text-xs text-destructive" data-testid="main-control-error">
            <CircleAlert className="h-3 w-3" />
            {displayError}
          </p>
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
      </div>
      )}

      {tab === "run" ? (
        <MainControlOptInToggles
          disabled={running || deepRunning}
          enableProjectLifecycleTools={enableProjectLifecycleTools}
          onChangeProjectLifecycleTools={setEnableProjectLifecycleTools}
          enableAntigravitySubagentTool={enableAntigravitySubagentTool}
          onChangeAntigravitySubagentTool={setEnableAntigravitySubagentTool}
          enableUserMcpTools={enableUserMcpTools}
          onChangeUserMcpTools={setEnableUserMcpTools}
          t={t}
        />
      ) : null}

      {tab === "run" && <MainControlSettingsBlock />}

      {/* R03=a + P0-04：深章产出切页保活展示；点击「一键存入草稿箱」按真实门控落 .qm-drafts/，绝不直写正式章。 */}
      <MainControlDeepOutputCard
        deepAutoSaveError={deepAutoSaveError}
        deepCopyNote={deepCopyNote}
        deepGatesOpen={deepGatesOpen}
        deepOutput={deepOutput}
        deepSaveNote={deepSaveNote}
        deepSavedDraftId={deepSavedDraftId}
        deepSavingDraft={deepSavingDraft}
        displayDeepChapter={displayDeepChapter}
        handleCopyDeepOutput={handleCopyDeepOutput}
        handleSaveDeepOutputToDrafts={handleSaveDeepOutputToDrafts}
        projectPath={projectPath}
        setDeepGatesOpen={setDeepGatesOpen}
        setTab={setTab}
        t={t}
        tab={tab}
      />

      {tab === "run" && (
        <MainControlStepsBlock
          steps={steps}
          busyApprovalCallId={busyApprovalCallId}
          onApproveStep={result?.approveToolCall && !running ? (callId) => void handleApproveStep(callId) : undefined}
          onRejectStep={result?.rejectToolCall && !running ? handleRejectStep : undefined}
        />
      )}

      {tab === "run" && (
      <div className="rounded-lg border p-2" data-testid="main-control-motion">
        <button
          type="button"
          onClick={() => setMotionOpen((v) => !v)}
          data-testid="main-control-motion-toggle"
          aria-expanded={motionOpen}
          aria-controls={motionPanelId}
          className="flex w-full items-center gap-2 text-left text-xs font-semibold"
        >
          <span>{motionOpen ? "▾" : "▸"}</span>
          {t("mainControl.motionTitle", "管线动态（实况拓扑）")}
        </button>
        {motionOpen && projectPath ? (
          <div id={motionPanelId} role="region" aria-label={t("mainControl.motionTitle", "管线动态（实况拓扑）")} className="mt-2">
            <PipelineMotionView projectPath={projectPath} embedded traceEntries={(steps.length > 0 ? liveTrace : trace).length > 0 ? (steps.length > 0 ? liveTrace : trace) : undefined} />
          </div>
        ) : null}
      </div>
      )}

      <MainControlRunPanels
        activitiesEmptyKey={activitiesEmptyKey}
        displayActivities={displayActivities}
        expanded={expanded}
        finalRoundsUsed={finalRoundsUsed}
        finalText={finalText}
        handleDraftAdopted={handleDraftAdopted}
        novelConfig={novelConfig}
        projectPath={projectPath}
        replaySnapshot={replaySnapshot}
        replayVerdictKey={replayVerdictKey}
        replayVerdictTone={replayVerdictTone}
        result={result}
        selectedFile={selectedFile}
        setActiveSettingsCategory={setActiveSettingsCategory}
        setActiveView={setActiveView}
        setExpanded={setExpanded}
        setExtraActivities={setExtraActivities}
        setSnapshotIngestOpen={setSnapshotIngestOpen}
        setTab={setTab}
        t={t}
        tab={tab}
        trace={trace}
        traceEmptyKey={traceEmptyKey}
      />
      </div>
      <AntigravitySnapshotIngestDialog
        key={projectPath}
        open={snapshotIngestOpen}
        onOpenChange={setSnapshotIngestOpen}
        projectPath={projectPath}
        fileTree={fileTree}
        defaultChapterPath={selectedFile}
        onPrefillPrompt={(prompt) => {
          useAntigravityAcpStore.getState().setComposerText?.(prompt)
          setActiveView?.("antigravityAcp")
        }}
        onCommitted={() => {
          bumpDataVersion?.()
        }}
      />
    </div>
  )
}

function MainControlOptInToggles(props: {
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
    <div className="flex flex-col gap-1.5">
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
