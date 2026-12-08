import { useCallback, useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { buildTraceEntries, invalidateChapterCache } from "@/lib/novel"
import type { MainControlResult, MainControlStep, MainControlTraceActivity, TraceEntry } from "@/lib/novel/control-plane"
import { useWikiStore } from "@/stores/wiki-store"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import type { AgentActivityEvent } from "@/lib/agent/types"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { AntigravitySnapshotIngestDialog } from "./antigravity-snapshot-ingest-dialog"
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
  parseChapterNumber,
  type DisplayActivity,
  type PlanBlueprintNotice,
  type TraceReplay,
} from "./main-control-view-helpers"
import {
  MainControlActionBar,
  MainControlGoalEditor,
  MainControlHeaderAndTabs,
  MainControlOptInToggles,
  MainControlStatusNotices,
} from "./main-control-run-controls"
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

function useMainControlStoreBindings(props: MainControlViewProps) {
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

  return {
    projectPath,
    llmConfig,
    novelConfig,
    enableProjectLifecycleTools,
    setEnableProjectLifecycleTools,
    enableAntigravitySubagentTool,
    setEnableAntigravitySubagentTool,
    enableUserMcpTools,
    setEnableUserMcpTools,
    novelMode,
    offlineMode,
    selectedFile,
    fileTree,
    aiWorkflowMode,
    setActiveView,
    setActiveSettingsCategory,
    setSelectedFile,
    setFileTree,
    bumpDataVersion,
    deepRunning,
    deepOutput,
    deepChapterNumber,
    deepStartAt,
    deepError,
    deepCancelledAt,
    deepActivities,
    deepSavedDraftId,
    deepAutoSaveError,
  }
}

function useMainControlLocalState() {
  const [snapshotIngestOpen, setSnapshotIngestOpen] = useState(false)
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
  // 运行起点（已运行秒数展示用；10s 心跳 tick 驱动重渲染，无假进度条）。
  const [runStartAt, setRunStartAt] = useState<number | null>(null)
  // 心跳 tick：运行时每 10 秒重渲染一次，用于卡住/超时提示（不碰主链计时）。
  const [tick, setTick] = useState(0)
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

  return {
    snapshotIngestOpen, setSnapshotIngestOpen,
    deepSavingDraft, setDeepSavingDraft,
    deepSaveNote, setDeepSaveNote,
    deepCopyNote, setDeepCopyNote,
    deepGatesOpen, setDeepGatesOpen,
    goal, goalRef, applyGoal,
    goalSource, setGoalSource,
    goalFromReplay, setGoalFromReplay,
    confirmReplayGoal, setConfirmReplayGoal,
    steps, setSteps, stepsRef,
    result, setResult, resultRef,
    resultProjectPathRef, runGoalRef,
    running, setRunning,
    busyApprovalCallId, setBusyApprovalCallId,
    error, setError,
    cancelledAt, setCancelledAt,
    tab, setTab,
    motionOpen, setMotionOpen,
    runStartAt, setRunStartAt,
    tick, setTick,
    trace, setTrace,
    expanded, setExpanded,
    replay, setReplay,
    planBlueprintNotice, setPlanBlueprintNotice,
    extraActivities, setExtraActivities,
  }
}

type MainControlLocalState = ReturnType<typeof useMainControlLocalState>

function useMainControlLifecycleSync(
  projectPath: string,
  deepRunning: boolean,
  state: MainControlLocalState,
  abortRef: MutableRefObject<AbortController | null>,
  activeApprovalToolRef: MutableRefObject<string | null>,
  mountedRef: MutableRefObject<boolean>,
  projectPathRef: MutableRefObject<string>,
) {
  const prevProjectPathRef = useRef(projectPath)
  const lastActiveProjectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath

  const {
    applyGoal, setBusyApprovalCallId, setCancelledAt, setConfirmReplayGoal,
    setDeepCopyNote, setDeepGatesOpen, setDeepSaveNote, setDeepSavingDraft,
    setError, setExpanded, setExtraActivities, setGoalFromReplay, setGoalSource,
    setPlanBlueprintNotice, setReplay, setResult, setRunStartAt, setRunning,
    setSnapshotIngestOpen, setSteps, setTick, setTrace,
    stepsRef, resultRef, resultProjectPathRef, runGoalRef, running,
  } = state

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [abortRef, mountedRef])

  useEffect(() => {
    clearMainControlGoalHandoff()
    clearMainControlTabHandoff()
  }, [])

  useEffect(() => {
    // RV-13：深章也要心跳——跑几十分钟期间必须有「慢 vs 死了」的可观测判定。
    if (!running && !deepRunning) return
    const timer = setInterval(() => setTick((v) => v + 1), 10_000)
    return () => clearInterval(timer)
  }, [running, deepRunning, setTick])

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
  }, [
    abortRef, activeApprovalToolRef, applyGoal, projectPath, resultProjectPathRef,
    resultRef, runGoalRef, setBusyApprovalCallId, setCancelledAt, setConfirmReplayGoal,
    setDeepCopyNote, setDeepGatesOpen, setDeepSaveNote, setDeepSavingDraft, setError,
    setExpanded, setExtraActivities, setGoalFromReplay, setGoalSource, setPlanBlueprintNotice,
    setReplay, setResult, setRunStartAt, setRunning, setSnapshotIngestOpen, setSteps,
    setTrace, stepsRef,
  ])
}

function buildDisplayMetrics(params: {
  result: MainControlResult | null
  running: boolean
  replay: TraceReplay
  liveActivities: AgentActivityEvent[]
  steps: MainControlStep[]
  deepRunning: boolean
  deepStartAt: number | null
  runStartAt: number | null
  error: string | null
  deepError: string | null
  cancelledAt: number | null
  deepCancelledAt: number | null
  deepChapterNumber: number | null | undefined
  currentChapterNumber: number | undefined
  t: TFunction
}) {
  const {
    result, running, replay, liveActivities, steps, deepRunning, deepStartAt,
    runStartAt, error, deepError, cancelledAt, deepCancelledAt,
    deepChapterNumber, currentChapterNumber, t,
  } = params
  // 回放快照（展示用）：本次运行一旦开始/已有结果，回放就完全不参与展示；运行中也不参与。
  const replaySnapshot = !result && !running && replay.status === "ready" ? replay.snapshot : null
  const displayActivities: DisplayActivity[] = liveActivities.length > 0
    ? liveActivities.map((activity) => ({
        key: activity.id,
        kind: activity.kind,
        title: activity.title,
        content: activity.content,
      }))
    : (replaySnapshot?.activities ?? []).map((activity: MainControlTraceActivity, index: number) => ({
        key: `replay:${index}`,
        kind: activity.kind,
        title: activity.title,
        // 快照只存 240 字摘要（R-08 体积纪律），回放里就只展示摘要，不假装是全文。
        content: activity.summary,
      }))
  const finalText = result?.finalText || replaySnapshot?.finalText || ""
  const finalRoundsUsed = result?.roundsUsed ?? replaySnapshot?.roundsUsed ?? 0
  const activitiesEmptyKey:
    | "mainControl.activitiesEmptySnapshot"
    | "mainControl.activitiesCorruptEmpty"
    | "mainControl.activitiesEmpty" = replaySnapshot
    ? "mainControl.activitiesEmptySnapshot"
    : replay.status === "corrupt"
      ? "mainControl.activitiesCorruptEmpty"
      : "mainControl.activitiesEmpty"
  const traceEmptyKey:
    | "mainControl.traceEmptySnapshot"
    | "mainControl.traceCorruptEmpty"
    | "mainControl.traceEmpty" = replaySnapshot
    ? "mainControl.traceEmptySnapshot"
    : replay.status === "corrupt"
      ? "mainControl.traceCorruptEmpty"
      : "mainControl.traceEmpty"
  const replayVerdictKey:
    | "mainControl.replayOk"
    | "mainControl.replayFailed"
    | "mainControl.replayOkUnknown"
    | null = replaySnapshot
    ? replaySnapshot.ok === true
      ? "mainControl.replayOk"
      : replaySnapshot.ok === false
        ? "mainControl.replayFailed"
        : "mainControl.replayOkUnknown"
    : null
  const replayVerdictTone:
    | "text-success"
    | "text-warning-foreground"
    | "text-muted-foreground" =
    replaySnapshot?.ok === true
      ? "text-success"
      : replaySnapshot?.ok === false
        ? "text-warning-foreground"
        : "text-muted-foreground"

  const stuckStep = running
    ? steps.find((s) => s.status === "running" && Date.now() - s.at > 90_000)
    : undefined
  const stuckSecs = stuckStep ? Math.floor((Date.now() - stuckStep.at) / 1000) : 0
  let deepLastProgressAt: number | null = null
  if (deepRunning) {
    deepLastProgressAt = deepStartAt
    for (const activity of liveActivities) {
      if (deepLastProgressAt === null || activity.timestamp > deepLastProgressAt) {
        deepLastProgressAt = activity.timestamp
      }
    }
  }
  const deepStuckSecs =
    deepLastProgressAt !== null ? Math.max(Math.floor((Date.now() - deepLastProgressAt) / 1000), 0) : 0
  const deepStuck = deepRunning && deepLastProgressAt !== null && deepStuckSecs > 90
  const stuckLabel = stuckStep ? stuckStep.name : t("mainControl.deepChapterStepLabel")
  const stuck = stuckStep !== undefined || deepStuck
  const stuckSeconds = stuckStep ? stuckSecs : deepStuckSecs
  const stuckTimeout = stuckSeconds >= 300
  const hasPendingApproval = steps.some((s) => s.status === "approval_required")
  const runningStep = running ? [...steps].reverse().find((s) => s.status === "running") : undefined
  const doneCount = steps.filter((s) => s.status !== "running" && s.status !== "approval_required").length
  const activeStartAt = running ? runStartAt : deepRunning ? deepStartAt : null
  const elapsedSecs = activeStartAt ? Math.max(Math.floor((Date.now() - activeStartAt) / 1000), 0) : 0

  return {
    replaySnapshot,
    displayActivities,
    finalText,
    finalRoundsUsed,
    activitiesEmptyKey,
    traceEmptyKey,
    replayVerdictKey,
    replayVerdictTone,
    stuckLabel,
    stuck,
    stuckSeconds,
    stuckTimeout,
    hasPendingApproval,
    runningStep,
    doneCount,
    activeStartAt,
    elapsedSecs,
    displayError: error ?? deepError,
    displayCancelledAt: cancelledAt ?? deepCancelledAt,
    displayDeepChapter: deepChapterNumber ?? currentChapterNumber,
  }
}

type MainControlMetrics = ReturnType<typeof buildDisplayMetrics>

/**
 * 主控 Agent 面板（阶段 1）：一句话目标 → 只读工具收集上下文 → 产出草稿。
 *
 * 正式正文不会被直写：写工具走 draftMode，草稿仍需在草稿区确认后才进正式库。
 * 运行轨迹同时进入热力图 session log（`recordModuleHit`）。
 */
function useMainControlActionsBundle(params: {
  store: ReturnType<typeof useMainControlStoreBindings>
  local: MainControlLocalState
  mountedRef: MutableRefObject<boolean>
  projectPathRef: MutableRefObject<string>
  activeApprovalToolRef: MutableRefObject<string | null>
  abortRef: MutableRefObject<AbortController | null>
  t: TFunction
}) {
  const { store, local, mountedRef, projectPathRef, activeApprovalToolRef, abortRef, t } = params

  const handleDraftAdopted = useCallback(
    (formalChapterPath: string) => {
      if (!mountedRef.current) return
      store.setSelectedFile?.(normalizePath(formalChapterPath))
      const targetRoot = projectPathRef.current.trim()
      if (!targetRoot) return
      invalidateChapterCache(targetRoot)
      void refreshAdoptedProjectFileTree({
        targetRoot,
        getActiveProjectPath: () => projectPathRef.current,
        isMounted: () => mountedRef.current,
        setFileTree: store.setFileTree,
        isDesktop: isTauri,
      })
    },
    [mountedRef, projectPathRef, store],
  )

  const currentChapterNumber = useMemo(
    () => parseChapterNumber(store.selectedFile?.split(/[\\/]/).pop() ?? "") ?? parseChapterNumber(local.goal),
    [store.selectedFile, local.goal],
  )
  const liveTrace = useMemo(() => buildTraceEntries(local.steps), [local.steps])
  const runActivities = useMemo(() => local.result?.activities ?? [], [local.result])
  const liveActivities = useMemo(
    () =>
      store.deepActivities.length > 0 || local.extraActivities.length > 0
        ? [...runActivities, ...store.deepActivities, ...local.extraActivities]
        : runActivities,
    [runActivities, store.deepActivities, local.extraActivities],
  )

  const runActions = useMainControlRunActions({
    abortRef, activeApprovalToolRef, aiWorkflowMode: store.aiWorkflowMode,
    applyGoal: local.applyGoal, bumpDataVersion: store.bumpDataVersion,
    busyApprovalCallId: local.busyApprovalCallId, currentChapterNumber,
    deepActivities: store.deepActivities, deepRunning: store.deepRunning,
    enableAntigravitySubagentTool: store.enableAntigravitySubagentTool,
    enableProjectLifecycleTools: store.enableProjectLifecycleTools,
    enableUserMcpTools: store.enableUserMcpTools, extraActivities: local.extraActivities,
    goal: local.goal, goalFromReplay: local.goalFromReplay, goalRef: local.goalRef,
    goalSource: local.goalSource, liveActivities, llmConfig: store.llmConfig, mountedRef,
    novelConfig: store.novelConfig, novelMode: store.novelMode, offlineMode: store.offlineMode,
    projectPath: store.projectPath, projectPathRef, result: local.result,
    resultProjectPathRef: local.resultProjectPathRef, resultRef: local.resultRef,
    runGoalRef: local.runGoalRef, running: local.running,
    setBusyApprovalCallId: local.setBusyApprovalCallId, setCancelledAt: local.setCancelledAt,
    setConfirmReplayGoal: local.setConfirmReplayGoal, setError: local.setError,
    setExtraActivities: local.setExtraActivities, setGoalFromReplay: local.setGoalFromReplay,
    setMotionOpen: local.setMotionOpen, setPlanBlueprintNotice: local.setPlanBlueprintNotice,
    setReplay: local.setReplay, setResult: local.setResult, setRunStartAt: local.setRunStartAt,
    setRunning: local.setRunning, setSteps: local.setSteps, setTrace: local.setTrace,
    stepsRef: local.stepsRef, t,
  })

  const deepActions = useMainControlDeepOutput({
    bumpDataVersion: store.bumpDataVersion, busyApprovalCallId: local.busyApprovalCallId,
    currentChapterNumber, deepChapterNumber: store.deepChapterNumber, deepOutput: store.deepOutput,
    deepRunning: store.deepRunning, deepSavedDraftId: store.deepSavedDraftId,
    deepSavingDraft: local.deepSavingDraft, goal: local.goal, goalRef: local.goalRef,
    llmConfig: store.llmConfig, mountedRef, novelConfig: store.novelConfig,
    projectPath: store.projectPath, projectPathRef, running: local.running,
    setCancelledAt: local.setCancelledAt, setDeepCopyNote: local.setDeepCopyNote,
    setDeepGatesOpen: local.setDeepGatesOpen, setDeepSaveNote: local.setDeepSaveNote,
    setDeepSavingDraft: local.setDeepSavingDraft, setError: local.setError, t,
  })

  return {
    handleDraftAdopted,
    currentChapterNumber,
    liveTrace,
    liveActivities,
    ...runActions,
    ...deepActions,
  }
}

/**
 * 主控 Agent 面板（阶段 1）：一句话目标 → 只读工具收集上下文 → 产出草稿。
 *
 * 正式正文不会被直写：写工具走 draftMode，草稿仍需在草稿区确认后才进正式库。
 * 运行轨迹同时进入热力图 session log（`recordModuleHit`）。
 */
export function MainControlView(props: MainControlViewProps = {}) {
  const { t } = useTranslation()
  const store = useMainControlStoreBindings(props)
  const local = useMainControlLocalState()
  const mountedRef = useRef(true)
  const projectPathRef = useRef(store.projectPath)
  const activeApprovalToolRef = useRef<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const motionPanelId = useId()

  useMainControlLifecycleSync(
    store.projectPath,
    store.deepRunning,
    local,
    abortRef,
    activeApprovalToolRef,
    mountedRef,
    projectPathRef,
  )

  const actions = useMainControlActionsBundle({
    store, local, mountedRef, projectPathRef, activeApprovalToolRef, abortRef, t,
  })

  void local.tick
  const metrics = buildDisplayMetrics({
    result: local.result, running: local.running, replay: local.replay,
    liveActivities: actions.liveActivities, steps: local.steps,
    deepRunning: store.deepRunning, deepStartAt: store.deepStartAt,
    runStartAt: local.runStartAt, error: local.error, deepError: store.deepError,
    cancelledAt: local.cancelledAt, deepCancelledAt: store.deepCancelledAt,
    deepChapterNumber: store.deepChapterNumber,
    currentChapterNumber: actions.currentChapterNumber, t,
  })

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" data-testid="main-control-view">
      <MainControlHeaderAndTabs tab={local.tab} setTab={local.setTab} t={t} />
      <MainControlPanelBody
        store={store}
        local={local}
        metrics={metrics}
        actions={actions}
        motionPanelId={motionPanelId}
        t={t}
      />
      <AntigravitySnapshotIngestDialog
        key={store.projectPath}
        open={local.snapshotIngestOpen}
        onOpenChange={local.setSnapshotIngestOpen}
        projectPath={store.projectPath}
        fileTree={store.fileTree}
        defaultChapterPath={store.selectedFile}
        onPrefillPrompt={(prompt) => {
          useAntigravityAcpStore.getState().setComposerText?.(prompt)
          store.setActiveView?.("antigravityAcp")
        }}
        onCommitted={() => {
          store.bumpDataVersion?.()
        }}
      />
    </div>
  )
}

function MainControlPanelBody({
  store,
  local,
  metrics,
  actions,
  motionPanelId,
  t,
}: {
  store: ReturnType<typeof useMainControlStoreBindings>
  local: MainControlLocalState
  metrics: MainControlMetrics
  actions: ReturnType<typeof useMainControlActionsBundle>
  motionPanelId: string
  t: TFunction
}) {
  return (
    <div
      role="tabpanel"
      id={`main-control-panel-${local.tab}`}
      aria-labelledby={`main-control-tab-${local.tab}`}
      className="flex flex-col gap-3"
    >
      {local.tab === "run" && (
        <MainControlRunTabSection
          store={store}
          local={local}
          metrics={metrics}
          liveTrace={actions.liveTrace}
          motionPanelId={motionPanelId}
          start={actions.start}
          stop={actions.stop}
          startDeepChapter={actions.startDeepChapter}
          handleApproveStep={actions.handleApproveStep}
          handleRejectStep={actions.handleRejectStep}
          t={t}
        />
      )}
      <MainControlDeepOutputCard
        deepAutoSaveError={store.deepAutoSaveError}
        deepCopyNote={local.deepCopyNote}
        deepGatesOpen={local.deepGatesOpen}
        deepOutput={store.deepOutput}
        deepSaveNote={local.deepSaveNote}
        deepSavedDraftId={store.deepSavedDraftId}
        deepSavingDraft={local.deepSavingDraft}
        displayDeepChapter={metrics.displayDeepChapter}
        handleCopyDeepOutput={actions.handleCopyDeepOutput}
        handleSaveDeepOutputToDrafts={actions.handleSaveDeepOutputToDrafts}
        projectPath={store.projectPath}
        setDeepGatesOpen={local.setDeepGatesOpen}
        setTab={local.setTab}
        t={t}
        tab={local.tab}
      />
      <MainControlRunPanels
        activitiesEmptyKey={metrics.activitiesEmptyKey}
        displayActivities={metrics.displayActivities}
        expanded={local.expanded}
        finalRoundsUsed={metrics.finalRoundsUsed}
        finalText={metrics.finalText}
        handleDraftAdopted={actions.handleDraftAdopted}
        novelConfig={store.novelConfig}
        projectPath={store.projectPath}
        replaySnapshot={metrics.replaySnapshot}
        replayVerdictKey={metrics.replayVerdictKey}
        replayVerdictTone={metrics.replayVerdictTone}
        result={local.result}
        selectedFile={store.selectedFile}
        setActiveSettingsCategory={store.setActiveSettingsCategory}
        setActiveView={store.setActiveView}
        setExpanded={local.setExpanded}
        setExtraActivities={local.setExtraActivities}
        setSnapshotIngestOpen={local.setSnapshotIngestOpen}
        setTab={local.setTab}
        t={t}
        tab={local.tab}
        trace={local.trace}
        traceEmptyKey={metrics.traceEmptyKey}
      />
    </div>
  )
}

function MainControlRunTabSection(props: {
  store: ReturnType<typeof useMainControlStoreBindings>
  local: MainControlLocalState
  metrics: MainControlMetrics
  liveTrace: TraceEntry[]
  motionPanelId: string
  start: (options?: { confirmedReplayGoal?: boolean }) => Promise<void>
  stop: () => void
  startDeepChapter: () => Promise<void>
  handleApproveStep: (callId: string) => Promise<void>
  handleRejectStep: (callId: string) => void
  t: TFunction
}) {
  const {
    store, local, metrics, liveTrace, motionPanelId,
    start, stop, startDeepChapter, handleApproveStep, handleRejectStep, t,
  } = props
  const activeTrace = (local.steps.length > 0 ? liveTrace : local.trace)
  return (
    <>
      <div className="flex flex-col gap-2 rounded-lg border p-2">
        <MainControlGoalEditor
          goal={local.goal}
          goalFromReplay={local.goalFromReplay}
          confirmReplayGoal={local.confirmReplayGoal}
          applyGoal={local.applyGoal}
          setGoalSource={local.setGoalSource}
          setGoalFromReplay={local.setGoalFromReplay}
          setConfirmReplayGoal={local.setConfirmReplayGoal}
          onConfirmReplay={() => void start({ confirmedReplayGoal: true })}
          t={t}
        />
        <MainControlActionBar
          running={local.running}
          deepRunning={store.deepRunning}
          hasPendingApproval={metrics.hasPendingApproval}
          busyApprovalCallId={local.busyApprovalCallId}
          goal={local.goal}
          novelMode={store.novelMode}
          chapterTargetChars={store.novelConfig.chapterTargetChars}
          activeStartAt={metrics.activeStartAt}
          elapsedSecs={metrics.elapsedSecs}
          runningStep={metrics.runningStep}
          steps={local.steps}
          doneCount={metrics.doneCount}
          onStop={stop}
          onStart={() => void start()}
          onStartDeep={() => void startDeepChapter()}
          onOpenHeatmap={() => store.setActiveView("moduleHeatmap")}
          t={t}
        />
        <MainControlStatusNotices
          displayError={metrics.displayError}
          planBlueprintNotice={local.planBlueprintNotice}
          running={local.running}
          deepRunning={store.deepRunning}
          displayCancelledAt={metrics.displayCancelledAt}
          stuck={metrics.stuck}
          stuckTimeout={metrics.stuckTimeout}
          stuckLabel={metrics.stuckLabel}
          stuckSeconds={metrics.stuckSeconds}
          replay={local.replay}
          t={t}
        />
      </div>
      <MainControlOptInToggles
        disabled={local.running || store.deepRunning}
        enableProjectLifecycleTools={store.enableProjectLifecycleTools}
        onChangeProjectLifecycleTools={store.setEnableProjectLifecycleTools}
        enableAntigravitySubagentTool={store.enableAntigravitySubagentTool}
        onChangeAntigravitySubagentTool={store.setEnableAntigravitySubagentTool}
        enableUserMcpTools={store.enableUserMcpTools}
        onChangeUserMcpTools={store.setEnableUserMcpTools}
        t={t}
      />
      <MainControlSettingsBlock />
      <MainControlStepsBlock
        steps={local.steps}
        busyApprovalCallId={local.busyApprovalCallId}
        onApproveStep={local.result?.approveToolCall && !local.running ? (callId) => void handleApproveStep(callId) : undefined}
        onRejectStep={local.result?.rejectToolCall && !local.running ? handleRejectStep : undefined}
      />
      <div className="rounded-lg border p-2" data-testid="main-control-motion">
        <button
          type="button"
          onClick={() => local.setMotionOpen((v) => !v)}
          data-testid="main-control-motion-toggle"
          aria-expanded={local.motionOpen}
          aria-controls={motionPanelId}
          className="flex w-full items-center gap-2 text-left text-xs font-semibold"
        >
          <span>{local.motionOpen ? "▾" : "▸"}</span>
          {t("mainControl.motionTitle", "管线动态（实况拓扑）")}
        </button>
        {local.motionOpen && store.projectPath ? (
          <div id={motionPanelId} role="region" aria-label={t("mainControl.motionTitle", "管线动态（实况拓扑）")} className="mt-2">
            <PipelineMotionView projectPath={store.projectPath} embedded traceEntries={activeTrace.length > 0 ? activeTrace : undefined} />
          </div>
        ) : null}
      </div>
    </>
  )
}
