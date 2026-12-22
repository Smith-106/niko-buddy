import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { invalidateChapterCache } from "@/lib/novel/chapter"
import { buildTraceEntries, persistNovelConfigPatch, resolveMainControlProviderCapabilityGap, type MainControlResult, type MainControlStep, type MainControlTraceActivity, type TraceEntry } from "@/lib/novel/control-plane"
import { useWikiStore } from "@/stores/wiki-store"
import { useMainControlRuntimeStore, type MainControlRuntimeState } from "@/stores/main-control-runtime-store"
import { useShallow } from "zustand/react/shallow"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import type { AgentActivityEvent } from "@/lib/agent/types"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { AntigravitySnapshotIngestDialog } from "./antigravity-snapshot-ingest-dialog"
import { MainControlSettingsBlock } from "./main-control-settings-block"
import { MainControlJobsStrip } from "./main-control-jobs-strip"
import { MainControlStepsBlock } from "./main-control-steps-block"
import { PipelineMotionView } from "./pipeline-motion-view"
import { clearMainControlGoalHandoff, clearMainControlTabHandoff, peekMainControlGoalHandoff, peekMainControlTabHandoff, type MainControlTab } from "./main-control-handoff"
import { parseChapterNumber, type DisplayActivity, type PlanBlueprintNotice, type TraceReplay } from "./main-control-view-helpers"
import { MainControlActionBar, MainControlGoalEditor, MainControlHeaderAndTabs, MainControlOptInToggles, MainControlProviderGapBanner, MainControlStatusNotices } from "./main-control-run-controls"
import { useMainControlRunActions } from "./use-main-control-run-actions"
import { useMainControlDeepOutput } from "./use-main-control-deep-output"
import { MainControlDeepOutputCard } from "./main-control-deep-output-card"
import { MainControlRunPanels } from "./main-control-run-panels"
import {
  MainControlAcpEmbeddedPane,
  loadMainControlEngineMode,
  saveMainControlEngineMode,
  type MainControlEngineMode,
} from "./main-control-acp-embedded"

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

type OptInToggleKey =
  | "enableProjectLifecycleTools"
  | "enableAntigravitySubagentTool"
  | "enableUserMcpTools"

function useMainControlOptInFlags(
  props: MainControlViewProps,
  novelConfig: ReturnType<typeof useWikiStore.getState>["novelConfig"],
  hasPersistedStore: boolean,
) {
  const [localProjectLifecycleTools, setLocalProjectLifecycleTools] = useOptInFlag(
    props.enableProjectLifecycleTools ?? (novelConfig.enableProjectLifecycleTools === true),
  )
  const [localAntigravitySubagentTool, setLocalAntigravitySubagentTool] = useOptInFlag(
    props.enableAntigravitySubagentTool ?? (novelConfig.enableAntigravitySubagentTool === true),
  )
  const [localUserMcpTools, setLocalUserMcpTools] = useOptInFlag(
    props.enableUserMcpTools ?? (novelConfig.enableUserMcpTools === true),
  )
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve())
  const persistOptInFlag = useCallback((key: OptInToggleKey, next: boolean) => {
    const originProjectPath = normalizePath(useWikiStore.getState().project?.path ?? "")
    const queueTask = async () => {
      const live = useWikiStore.getState()
      if (typeof live.setNovelConfig !== "function") return
      if (normalizePath(live.project?.path ?? "") !== originProjectPath) return
      await persistNovelConfigPatch({
        patch: { [key]: next },
        prev: live.novelConfig,
        projectId: live.project?.id,
        projectPath: live.project?.path ?? "",
        apply: (patch) => {
          const current = useWikiStore.getState()
          if (normalizePath(current.project?.path ?? "") !== originProjectPath) return
          current.setNovelConfig?.(patch)
        },
      })
    }
    persistQueueRef.current = persistQueueRef.current
      .then(queueTask)
      .catch((err) => {
        logger.warn("MainControlView", `persist ${key} failed`, { error: toErrorMessage(err) })
      })
  }, [])
  const enableProjectLifecycleTools =
    props.enableProjectLifecycleTools !== undefined
      ? localProjectLifecycleTools
      : hasPersistedStore
        ? novelConfig.enableProjectLifecycleTools === true
        : localProjectLifecycleTools
  const enableAntigravitySubagentTool =
    props.enableAntigravitySubagentTool !== undefined
      ? localAntigravitySubagentTool
      : hasPersistedStore
        ? novelConfig.enableAntigravitySubagentTool === true
        : localAntigravitySubagentTool
  const enableUserMcpTools =
    props.enableUserMcpTools !== undefined
      ? localUserMcpTools
      : hasPersistedStore
        ? novelConfig.enableUserMcpTools === true
        : localUserMcpTools
  const setEnableProjectLifecycleTools = useCallback(
    (next: boolean) => {
      if (props.enableProjectLifecycleTools !== undefined || !hasPersistedStore) {
        setLocalProjectLifecycleTools(next)
        return
      }
      persistOptInFlag("enableProjectLifecycleTools", next)
    },
    [hasPersistedStore, persistOptInFlag, props.enableProjectLifecycleTools, setLocalProjectLifecycleTools],
  )
  const setEnableAntigravitySubagentTool = useCallback(
    (next: boolean) => {
      if (props.enableAntigravitySubagentTool !== undefined || !hasPersistedStore) {
        setLocalAntigravitySubagentTool(next)
        return
      }
      persistOptInFlag("enableAntigravitySubagentTool", next)
    },
    [hasPersistedStore, persistOptInFlag, props.enableAntigravitySubagentTool, setLocalAntigravitySubagentTool],
  )
  const setEnableUserMcpTools = useCallback(
    (next: boolean) => {
      if (props.enableUserMcpTools !== undefined || !hasPersistedStore) {
        setLocalUserMcpTools(next)
        return
      }
      persistOptInFlag("enableUserMcpTools", next)
    },
    [hasPersistedStore, persistOptInFlag, props.enableUserMcpTools, setLocalUserMcpTools],
  )
  return {
    enableProjectLifecycleTools,
    setEnableProjectLifecycleTools,
    enableAntigravitySubagentTool,
    setEnableAntigravitySubagentTool,
    enableUserMcpTools,
    setEnableUserMcpTools,
  }
}

function useMainControlStoreBindings(props: MainControlViewProps) {
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const setNovelConfig = useWikiStore((s) => s.setNovelConfig)
  const optInFlags = useMainControlOptInFlags(props, novelConfig, typeof setNovelConfig === "function")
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
  // P0-04 / Wave 3A：深章与常规主控运行态均放纯内存 Store，同项目切页保活，换项目立即 abort 并清零。
  const runtime = useMainControlRuntimeStore(
    useShallow((s) => ({
      deepRunning: s.deepRunning, deepOutput: s.deepOutput, deepChapterNumber: s.deepChapterNumber,
      deepStartAt: s.deepStartAt, deepError: s.deepError, deepCancelledAt: s.deepCancelledAt,
      deepActivities: s.deepActivities, deepSavedDraftId: s.deepSavedDraftId, deepAutoSaveError: s.deepAutoSaveError,
      runRunning: s.runRunning, runStartAt: s.runStartAt, runGoal: s.runGoal, runSteps: s.runSteps,
      runResult: s.runResult, runResultProjectPath: s.runResultProjectPath, runTrace: s.runTrace,
      runError: s.runError, runCancelledAt: s.runCancelledAt,
      runPlanBlueprintNotice: s.runPlanBlueprintNotice, runExtraActivities: s.runExtraActivities,
    })),
  )

  return {
    projectPath, llmConfig, novelConfig, ...optInFlags, novelMode, offlineMode,
    selectedFile, fileTree, aiWorkflowMode, setActiveView, setActiveSettingsCategory,
    setSelectedFile, setFileTree, bumpDataVersion, ...runtime,
  }
}

type MainRunSetterKey =
  | "runSteps" | "runResult" | "runRunning" | "runError" | "runCancelledAt"
  | "runStartAt" | "runTrace" | "runPlanBlueprintNotice" | "runExtraActivities"

function makeMainRunSetter<K extends MainRunSetterKey>(
  key: K,
  syncRef?: MutableRefObject<MainControlRuntimeState[K]>,
) {
  return (next: MainControlRuntimeState[K] | ((prev: MainControlRuntimeState[K]) => MainControlRuntimeState[K])) => {
    const rt = useMainControlRuntimeStore.getState()
    const resolved =
      typeof next === "function"
        ? (next as (prev: MainControlRuntimeState[K]) => MainControlRuntimeState[K])(rt[key])
        : next
    if (syncRef) syncRef.current = resolved
    rt.patchMainRunState({ [key]: resolved })
  }
}

function useMainControlLocalState(store: ReturnType<typeof useMainControlStoreBindings>) {
  const { projectPath } = store
  const [snapshotIngestOpen, setSnapshotIngestOpen] = useState(false)
  const [deepSavingDraft, setDeepSavingDraft] = useState(false)
  const [deepSaveNote, setDeepSaveNote] = useState<{ text: string; isError: boolean } | null>(null)
  const [deepCopyNote, setDeepCopyNote] = useState<string | null>(null)
  const [deepGatesOpen, setDeepGatesOpen] = useState(false)
  // 章节页「生成本章草稿」交接的目标只预填，不自动执行（批次二·8）。
  // 同项目切回主控时若后台常规运行已有目标，也保留该目标回显。
  const goalInitRef = useRef<{ value: string; fromHandoff: boolean } | null>(null)
  if (goalInitRef.current === null) {
    const handoff = peekMainControlGoalHandoff(projectPath)
    if (handoff) {
      goalInitRef.current = { value: handoff, fromHandoff: true }
    } else {
      const rt = useMainControlRuntimeStore.getState()
      const normalized = projectPath ? normalizePath(projectPath).replace(/\/+$/, "") : ""
      const preservedGoal = rt.projectPath === normalized && rt.runGoal ? rt.runGoal : ""
      goalInitRef.current = { value: preservedGoal, fromHandoff: false }
    }
  }
  const goalRef = useRef<string>(goalInitRef.current.value)
  const goalSyncRef = useRef<((value: string) => void) | null>(null)
  const [goalSource, setGoalSource] = useState<"chapter-draft-handoff" | "user-input">(() =>
    goalInitRef.current?.fromHandoff ? "chapter-draft-handoff" : "user-input",
  )
  const [goalFromReplay, setGoalFromReplay] = useState(false)
  const [confirmReplayGoal, setConfirmReplayGoal] = useState(false)
  const applyGoal = useCallback((value: string) => {
    goalRef.current = value
    goalSyncRef.current?.(value)
  }, [])

  const stepsRef = useRef<MainControlStep[]>(store.runSteps)
  stepsRef.current = store.runSteps
  const resultRef = useRef<MainControlResult | null>(store.runResult)
  resultRef.current = store.runResult
  const resultProjectPathRef = useRef<string | null>(store.runResultProjectPath)
  resultProjectPathRef.current = store.runResultProjectPath
  const runGoalRef = useRef(store.runGoal)
  runGoalRef.current = store.runGoal

  const storeSetters = useMemo(
    () => ({
      setSteps: makeMainRunSetter("runSteps", stepsRef),
      setResult: makeMainRunSetter("runResult", resultRef),
      setRunning: makeMainRunSetter("runRunning"),
      setError: makeMainRunSetter("runError"),
      setCancelledAt: makeMainRunSetter("runCancelledAt"),
      setRunStartAt: makeMainRunSetter("runStartAt"),
      setTrace: makeMainRunSetter("runTrace"),
      setPlanBlueprintNotice: makeMainRunSetter("runPlanBlueprintNotice"),
      setExtraActivities: makeMainRunSetter("runExtraActivities"),
    }),
    [],
  )

  const [busyApprovalCallId, setBusyApprovalCallId] = useState<string | null>(null)
  const [tab, setTab] = useState<MainControlTab>(() => peekMainControlTabHandoff(projectPath) ?? "run")
  const [motionOpen, setMotionOpen] = useState(true)
  const [expanded, setExpanded] = useState<string[]>([])
  const [replay, setReplay] = useState<TraceReplay>({ status: "idle" })

  return {
    snapshotIngestOpen, setSnapshotIngestOpen,
    deepSavingDraft, setDeepSavingDraft,
    deepSaveNote, setDeepSaveNote,
    deepCopyNote, setDeepCopyNote,
    deepGatesOpen, setDeepGatesOpen,
    goalRef, goalSyncRef, applyGoal,
    goalSource, setGoalSource,
    goalFromReplay, setGoalFromReplay,
    confirmReplayGoal, setConfirmReplayGoal,
    steps: store.runSteps, stepsRef,
    result: store.runResult, resultRef,
    resultProjectPathRef, runGoalRef,
    running: store.runRunning,
    busyApprovalCallId, setBusyApprovalCallId,
    error: store.runError,
    cancelledAt: store.runCancelledAt,
    tab, setTab,
    motionOpen, setMotionOpen,
    runStartAt: store.runStartAt,
    trace: store.runTrace,
    expanded, setExpanded,
    replay, setReplay,
    planBlueprintNotice: store.runPlanBlueprintNotice,
    extraActivities: store.runExtraActivities,
    ...storeSetters,
  }
}

type MainControlLocalState = ReturnType<typeof useMainControlLocalState>

function useMainControlLifecycleSync(
  projectPath: string,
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
    applyGoal, setBusyApprovalCallId, setConfirmReplayGoal,
    setDeepCopyNote, setDeepGatesOpen, setDeepSaveNote, setDeepSavingDraft,
    setExpanded, setGoalFromReplay, setGoalSource, setReplay,
    setSnapshotIngestOpen, stepsRef, resultRef, resultProjectPathRef, runGoalRef,
  } = state

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // 仅中止未落定的审批调用；常规主控任务托管在 useMainControlRuntimeStore 跨页保活。
      abortRef.current?.abort()
    }
  }, [abortRef, mountedRef])

  useEffect(() => {
    clearMainControlGoalHandoff(projectPathRef.current)
    clearMainControlTabHandoff(projectPathRef.current)
  }, [projectPathRef])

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
      activeApprovalToolRef.current === "project_create" ||
      activeApprovalToolRef.current === "project_open"
    if (!isProjectSwitchApproval) {
      abortRef.current?.abort()
      abortRef.current = null
      setBusyApprovalCallId(null)
    }
    stepsRef.current = []
    resultRef.current = null
    resultProjectPathRef.current = null
    runGoalRef.current = ""
    setReplay({ status: "idle" })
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
    resultRef, runGoalRef, setBusyApprovalCallId, setConfirmReplayGoal,
    setDeepCopyNote, setDeepGatesOpen, setDeepSaveNote, setDeepSavingDraft,
    setExpanded, setGoalFromReplay, setGoalSource, setReplay, setSnapshotIngestOpen, stepsRef,
  ])
}

function computeHeartbeatMetrics(params: {
  running: boolean
  deepRunning: boolean
  steps: MainControlStep[]
  liveActivities: AgentActivityEvent[]
  runStartAt: number | null
  deepStartAt: number | null
  t: TFunction
}) {
  const { running, deepRunning, steps, liveActivities, runStartAt, deepStartAt, t } = params
  const now = Date.now()
  const stuckStep = running
    ? steps.find((s) => s.status === "running" && now - s.at > 90_000)
    : undefined
  const stuckSecs = stuckStep ? Math.floor((now - stuckStep.at) / 1000) : 0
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
    deepLastProgressAt !== null ? Math.max(Math.floor((now - deepLastProgressAt) / 1000), 0) : 0
  const deepStuck = deepRunning && deepLastProgressAt !== null && deepStuckSecs > 90
  const stuckLabel = stuckStep ? stuckStep.name : t("mainControl.deepChapterStepLabel")
  const stuck = stuckStep !== undefined || deepStuck
  const stuckSeconds = stuckStep ? stuckSecs : deepStuckSecs
  const stuckTimeout = stuckSeconds >= 300
  const activeStartAt = running ? runStartAt : deepRunning ? deepStartAt : null
  const elapsedSecs = activeStartAt ? Math.max(Math.floor((now - activeStartAt) / 1000), 0) : 0
  return {
    stuckLabel,
    stuck,
    stuckSeconds,
    stuckTimeout,
    activeStartAt,
    elapsedSecs,
  }
}

function buildDisplayMetrics(params: {
  result: MainControlResult | null
  running: boolean
  replay: TraceReplay
  liveActivities: AgentActivityEvent[]
  steps: MainControlStep[]
  error: string | null
  deepError: string | null
  cancelledAt: number | null
  deepCancelledAt: number | null
  deepChapterNumber: number | null | undefined
  currentChapterNumber: number | undefined
}) {
  const {
    result, running, replay, liveActivities, steps,
    error, deepError, cancelledAt, deepCancelledAt,
    deepChapterNumber, currentChapterNumber,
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

  const hasPendingApproval = steps.some((s) => s.status === "approval_required")
  const runningStep = running ? [...steps].reverse().find((s) => s.status === "running") : undefined
  const doneCount = steps.filter((s) => s.status !== "running" && s.status !== "approval_required").length

  return {
    replaySnapshot,
    displayActivities,
    finalText,
    finalRoundsUsed,
    activitiesEmptyKey,
    traceEmptyKey,
    replayVerdictKey,
    replayVerdictTone,
    hasPendingApproval,
    runningStep,
    doneCount,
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

  const resolveCurrentChapterNumber = useCallback(
    () => parseChapterNumber(store.selectedFile?.split(/[\\/]/).pop() ?? "") ?? parseChapterNumber(local.goalRef.current),
    [store.selectedFile, local.goalRef],
  )
  const currentChapterNumber = resolveCurrentChapterNumber()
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
    busyApprovalCallId: local.busyApprovalCallId,
    get currentChapterNumber() {
      return resolveCurrentChapterNumber()
    },
    deepActivities: store.deepActivities, deepRunning: store.deepRunning,
    enableAntigravitySubagentTool: store.enableAntigravitySubagentTool,
    enableProjectLifecycleTools: store.enableProjectLifecycleTools,
    enableUserMcpTools: store.enableUserMcpTools, extraActivities: local.extraActivities,
    get goal() {
      return local.goalRef.current
    },
    goalFromReplay: local.goalFromReplay, goalRef: local.goalRef,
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
    get currentChapterNumber() {
      return resolveCurrentChapterNumber()
    },
    deepChapterNumber: store.deepChapterNumber, deepOutput: store.deepOutput,
    deepRunning: store.deepRunning, deepSavedDraftId: store.deepSavedDraftId,
    deepSavingDraft: local.deepSavingDraft,
    get goal() {
      return local.goalRef.current
    },
    goalRef: local.goalRef,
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
  const local = useMainControlLocalState(store)
  const [engineMode, setEngineMode] = useState<MainControlEngineMode>(loadMainControlEngineMode)
  const handleEngineModeChange = useCallback(
    (next: MainControlEngineMode) => {
      setEngineMode(next)
      saveMainControlEngineMode(next)
      if (next === "acp") {
        local.setTab("run")
      }
    },
    [local],
  )
  const mountedRef = useRef(true)
  const projectPathRef = useRef(store.projectPath)
  const activeApprovalToolRef = useRef<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const motionPanelId = useId()

  useMainControlLifecycleSync(
    store.projectPath,
    local,
    abortRef,
    activeApprovalToolRef,
    mountedRef,
    projectPathRef,
  )

  const actions = useMainControlActionsBundle({
    store, local, mountedRef, projectPathRef, activeApprovalToolRef, abortRef, t,
  })

  const metrics = buildDisplayMetrics({
    result: local.result, running: local.running, replay: local.replay,
    liveActivities: actions.liveActivities, steps: local.steps,
    error: local.error, deepError: store.deepError,
    cancelledAt: local.cancelledAt, deepCancelledAt: store.deepCancelledAt,
    deepChapterNumber: store.deepChapterNumber,
    currentChapterNumber: actions.currentChapterNumber,
  })

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" data-testid="main-control-view">
      <MainControlHeaderAndTabs
        tab={local.tab}
        setTab={local.setTab}
        engineMode={engineMode}
        onEngineModeChange={handleEngineModeChange}
        t={t}
      />
      <MainControlPanelBody
        store={store}
        local={local}
        metrics={metrics}
        actions={actions}
        motionPanelId={motionPanelId}
        engineMode={engineMode}
        onEngineModeChange={handleEngineModeChange}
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
  engineMode,
  onEngineModeChange,
  t,
}: {
  store: ReturnType<typeof useMainControlStoreBindings>
  local: MainControlLocalState
  metrics: MainControlMetrics
  actions: ReturnType<typeof useMainControlActionsBundle>
  motionPanelId: string
  engineMode: MainControlEngineMode
  onEngineModeChange: (next: MainControlEngineMode) => void
  t: TFunction
}) {
  const handleOpenDraftsTab = useCallback(() => local.setTab("drafts"), [local])
  const handleOpenStandaloneAcp = useCallback(() => store.setActiveView("antigravityAcp"), [store])
  const handleUseInlineAcp = useCallback(() => onEngineModeChange("acp"), [onEngineModeChange])

  return (
    <div
      role="tabpanel"
      id={`main-control-panel-${local.tab}`}
      aria-labelledby={`main-control-tab-${local.tab}`}
      className="@container/mc flex flex-col gap-3"
    >
      {local.tab === "run" && engineMode === "acp" ? (
        <MainControlAcpEmbeddedPane
          goalText={local.goalRef.current}
          onOpenDraftsTab={handleOpenDraftsTab}
          onOpenStandaloneAcp={handleOpenStandaloneAcp}
          t={t}
        />
      ) : null}
      {local.tab === "run" && engineMode === "builtin" && (
        <MainControlRunTabSection
          store={store}
          local={local}
          metrics={metrics}
          liveActivities={actions.liveActivities}
          liveTrace={actions.liveTrace}
          motionPanelId={motionPanelId}
          start={actions.start}
          continueFromMaxRounds={actions.continueFromMaxRounds}
          stop={actions.stop}
          startDeepChapter={actions.startDeepChapter}
          handleApproveStep={actions.handleApproveStep}
          handleRejectStep={actions.handleRejectStep}
          onUseInlineAcp={handleUseInlineAcp}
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

/**
 * 隔离目标输入与 10s 心跳 tick 的顶部控制卡：
 * 打字与定时心跳仅重渲染此局部卡片，不触发下方步骤列表与管线动态拓扑重渲染。
 */
const MainControlRunControlsCard = memo(function MainControlRunControlsCard(props: {
  goalRef: MutableRefObject<string>
  goalSyncRef: MutableRefObject<((value: string) => void) | null>
  goalSource: "chapter-draft-handoff" | "user-input"
  goalFromReplay: boolean
  confirmReplayGoal: boolean
  setGoalSource: (src: "chapter-draft-handoff" | "user-input") => void
  setGoalFromReplay: (v: boolean) => void
  setConfirmReplayGoal: (v: boolean) => void
  running: boolean
  deepRunning: boolean
  hasPendingApproval: boolean
  busyApprovalCallId: string | null
  novelMode: boolean
  chapterTargetChars: number
  runStartAt: number | null
  deepStartAt: number | null
  runningStep: MainControlStep | undefined
  steps: MainControlStep[]
  doneCount: number
  liveActivities: AgentActivityEvent[]
  displayError: string | null
  planBlueprintNotice: PlanBlueprintNotice | null
  displayCancelledAt: number | null
  hitMaxRounds?: boolean
  maxRounds?: number
  onContinueMaxRounds?: () => void
  replay: TraceReplay
  onStop: () => void
  onStart: (options?: { confirmedReplayGoal?: boolean }) => Promise<void>
  onStartDeep: () => Promise<void>
  onOpenHeatmap: () => void
  t: TFunction
}) {
  const {
    goalRef, goalSyncRef, goalSource, goalFromReplay, confirmReplayGoal,
    setGoalSource, setGoalFromReplay, setConfirmReplayGoal,
    running, deepRunning, hasPendingApproval, busyApprovalCallId,
    novelMode, chapterTargetChars, runStartAt, deepStartAt,
    runningStep, steps, doneCount, liveActivities,
    displayError, planBlueprintNotice, displayCancelledAt, hitMaxRounds, maxRounds, onContinueMaxRounds, replay,
    onStop, onStart, onStartDeep, onOpenHeatmap, t,
  } = props

  const [goal, setGoal] = useState(() => goalRef.current)
  // 心跳 tick 隔离在本卡片内：运行时每 10 秒局部刷新耗时与卡住/超时提示。
  const [tick, setTick] = useState(0)

  useEffect(() => {
    setGoal(goalRef.current)
    goalSyncRef.current = setGoal
    return () => {
      if (goalSyncRef.current === setGoal) {
        goalSyncRef.current = null
      }
    }
  }, [goalRef, goalSyncRef])

  useEffect(() => {
    // RV-13：深章也要心跳——跑几十分钟期间必须有「慢 vs 死了」的可观测判定。
    if (!running && !deepRunning) return
    const timer = setInterval(() => setTick((v) => v + 1), 10_000)
    return () => clearInterval(timer)
  }, [running, deepRunning])

  const applyLocalGoal = useCallback(
    (value: string) => {
      goalRef.current = value
      setGoal(value)
    },
    [goalRef],
  )

  const handleSetGoalSource = useCallback(
    (src: "chapter-draft-handoff" | "user-input") => {
      if (src !== goalSource) setGoalSource(src)
    },
    [goalSource, setGoalSource],
  )

  const handleSetGoalFromReplay = useCallback(
    (v: boolean) => {
      if (v !== goalFromReplay) setGoalFromReplay(v)
    },
    [goalFromReplay, setGoalFromReplay],
  )

  const handleSetConfirmReplayGoal = useCallback(
    (v: boolean) => {
      if (v !== confirmReplayGoal) setConfirmReplayGoal(v)
    },
    [confirmReplayGoal, setConfirmReplayGoal],
  )

  void tick
  const heartbeat = computeHeartbeatMetrics({
    running,
    deepRunning,
    steps,
    liveActivities,
    runStartAt,
    deepStartAt,
    t,
  })

  return (
    <div className="flex flex-col gap-2 rounded-lg border p-2">
      <MainControlGoalEditor
        goal={goal}
        goalFromReplay={goalFromReplay}
        confirmReplayGoal={confirmReplayGoal}
        applyGoal={applyLocalGoal}
        setGoalSource={handleSetGoalSource}
        setGoalFromReplay={handleSetGoalFromReplay}
        setConfirmReplayGoal={handleSetConfirmReplayGoal}
        onConfirmReplay={() => void onStart({ confirmedReplayGoal: true })}
        t={t}
      />
      <MainControlActionBar
        running={running}
        deepRunning={deepRunning}
        hasPendingApproval={hasPendingApproval}
        busyApprovalCallId={busyApprovalCallId}
        goal={goal}
        novelMode={novelMode}
        chapterTargetChars={chapterTargetChars}
        activeStartAt={heartbeat.activeStartAt}
        elapsedSecs={heartbeat.elapsedSecs}
        runningStep={runningStep}
        steps={steps}
        doneCount={doneCount}
        onStop={onStop}
        onStart={() => void onStart()}
        onStartDeep={() => void onStartDeep()}
        onOpenHeatmap={onOpenHeatmap}
        t={t}
      />
      <MainControlStatusNotices
        displayError={displayError}
        planBlueprintNotice={planBlueprintNotice}
        running={running}
        deepRunning={deepRunning}
        displayCancelledAt={displayCancelledAt}
        hitMaxRounds={hitMaxRounds && !hasPendingApproval && busyApprovalCallId === null}
        maxRounds={maxRounds}
        onContinueMaxRounds={onContinueMaxRounds}
        stuck={heartbeat.stuck}
        stuckTimeout={heartbeat.stuckTimeout}
        stuckLabel={heartbeat.stuckLabel}
        stuckSeconds={heartbeat.stuckSeconds}
        replay={replay}
        t={t}
      />
    </div>
  )
})

const MainControlMotionCard = memo(function MainControlMotionCard({
  motionOpen,
  motionPanelId,
  projectPath,
  traceEntries,
  onToggleMotion,
  t,
}: {
  motionOpen: boolean
  motionPanelId: string
  projectPath: string
  traceEntries: TraceEntry[] | undefined
  onToggleMotion: () => void
  t: TFunction
}) {
  return (
    <div className="min-w-0 rounded-lg border p-2" data-testid="main-control-motion">
      <button
        type="button"
        onClick={onToggleMotion}
        data-testid="main-control-motion-toggle"
        aria-expanded={motionOpen}
        aria-controls={motionPanelId}
        className="flex min-h-6 w-full items-center gap-2 py-1 text-left text-xs font-semibold"
      >
        <span>{motionOpen ? "▾" : "▸"}</span>
        {t("mainControl.motionTitle")}
      </button>
      {motionOpen && projectPath ? (
        <div id={motionPanelId} role="region" aria-label={t("mainControl.motionTitle")} className="mt-2">
          <PipelineMotionView projectPath={projectPath} embedded traceEntries={traceEntries} />
        </div>
      ) : null}
    </div>
  )
})

function MainControlRunTabSection(props: {
  store: ReturnType<typeof useMainControlStoreBindings>
  local: MainControlLocalState
  metrics: MainControlMetrics
  liveActivities: AgentActivityEvent[]
  liveTrace: TraceEntry[]
  motionPanelId: string
  start: (options?: { confirmedReplayGoal?: boolean }) => Promise<void>
  continueFromMaxRounds: () => Promise<void>
  stop: () => void
  startDeepChapter: () => Promise<void>
  handleApproveStep: (callId: string) => Promise<void>
  handleRejectStep: (callId: string) => void
  onUseInlineAcp: () => void
  t: TFunction
}) {
  const {
    store, local, metrics, liveActivities, liveTrace, motionPanelId,
    start, continueFromMaxRounds, stop, startDeepChapter, handleApproveStep, handleRejectStep, onUseInlineAcp, t,
  } = props
  const activeTrace = useMemo(
    () => (local.steps.length > 0 ? liveTrace : local.trace),
    [local.steps.length, liveTrace, local.trace],
  )
  const motionTraceEntries = activeTrace.length > 0 ? activeTrace : undefined

  const canApprove = Boolean(local.result?.approveToolCall && !local.running)
  const canReject = Boolean(local.result?.rejectToolCall && !local.running)
  const onApproveStepStable = useCallback(
    (callId: string) => {
      void handleApproveStep(callId)
    },
    [handleApproveStep],
  )
  const { setActiveView, setActiveSettingsCategory } = store
  const { setMotionOpen } = local
  const providerGap = useMemo(() => resolveMainControlProviderCapabilityGap(store.llmConfig), [store.llmConfig])
  const handleOpenHeatmap = useCallback(() => {
    setActiveView("moduleHeatmap")
  }, [setActiveView])
  const handleOpenAntigravityAcp = useCallback(() => {
    setActiveView("antigravityAcp")
  }, [setActiveView])
  const handleOpenLlmSettings = useCallback(() => {
    setActiveSettingsCategory("llm")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])
  const handleOpenExternalControl = useCallback(() => {
    setActiveSettingsCategory("external-control")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])
  const handleOpenModelRoutes = useCallback(() => {
    setActiveView("modelRoutes")
  }, [setActiveView])
  const handleToggleMotion = useCallback(() => {
    setMotionOpen((v) => !v)
  }, [setMotionOpen])

  return (
    <>
      {providerGap ? (
        <MainControlProviderGapBanner
          gap={providerGap}
          hasProject={Boolean(store.projectPath.trim())}
          projectPath={store.projectPath}
          onUseInlineAcp={onUseInlineAcp}
          onOpenAntigravityAcp={handleOpenAntigravityAcp}
          onOpenLlmSettings={handleOpenLlmSettings}
          onOpenExternalControl={handleOpenExternalControl}
          onOpenModelRoutes={handleOpenModelRoutes}
          t={t}
        />
      ) : null}
      <div className="grid grid-cols-1 items-start gap-3 @[1024px]/mc:grid-cols-[minmax(0,1.2fr)_minmax(0,0.9fr)]">
        <MainControlRunControlsCard
          goalRef={local.goalRef}
          goalSyncRef={local.goalSyncRef}
          goalSource={local.goalSource}
          goalFromReplay={local.goalFromReplay}
          confirmReplayGoal={local.confirmReplayGoal}
          setGoalSource={local.setGoalSource}
          setGoalFromReplay={local.setGoalFromReplay}
          setConfirmReplayGoal={local.setConfirmReplayGoal}
          running={local.running}
          deepRunning={store.deepRunning}
          hasPendingApproval={metrics.hasPendingApproval}
          busyApprovalCallId={local.busyApprovalCallId}
          novelMode={store.novelMode}
          chapterTargetChars={store.novelConfig.chapterTargetChars}
          runStartAt={local.runStartAt}
          deepStartAt={store.deepStartAt}
          runningStep={metrics.runningStep}
          steps={local.steps}
          doneCount={metrics.doneCount}
          liveActivities={liveActivities}
          displayError={metrics.displayError}
          planBlueprintNotice={local.planBlueprintNotice}
          displayCancelledAt={metrics.displayCancelledAt}
          hitMaxRounds={local.result?.hitMaxRounds}
          maxRounds={local.result?.maxRounds ?? store.novelConfig.mainControlMaxRounds}
          onContinueMaxRounds={() => void continueFromMaxRounds()}
          replay={local.replay}
          onStop={stop}
          onStart={start}
          onStartDeep={startDeepChapter}
          onOpenHeatmap={handleOpenHeatmap}
          t={t}
        />
        <div className="flex min-w-0 flex-col gap-3">
          <MainControlJobsStrip projectPath={store.projectPath} onOpenView={store.setActiveView} />
          <MainControlOptInToggles
            disabled={
              local.running ||
              store.deepRunning ||
              metrics.hasPendingApproval ||
              local.busyApprovalCallId !== null
            }
            enableProjectLifecycleTools={store.enableProjectLifecycleTools}
            onChangeProjectLifecycleTools={store.setEnableProjectLifecycleTools}
            enableAntigravitySubagentTool={store.enableAntigravitySubagentTool}
            onChangeAntigravitySubagentTool={store.setEnableAntigravitySubagentTool}
            enableUserMcpTools={store.enableUserMcpTools}
            onChangeUserMcpTools={store.setEnableUserMcpTools}
            t={t}
          />
          <MainControlSettingsBlock />
        </div>
      </div>
      <div className="grid grid-cols-1 items-start gap-3 @[1024px]/mc:grid-cols-2">
        <MainControlStepsBlock
          steps={local.steps}
          busyApprovalCallId={local.busyApprovalCallId}
          onApproveStep={canApprove ? onApproveStepStable : undefined}
          onRejectStep={canReject ? handleRejectStep : undefined}
        />
        <MainControlMotionCard
          motionOpen={local.motionOpen}
          motionPanelId={motionPanelId}
          projectPath={store.projectPath}
          traceEntries={motionTraceEntries}
          onToggleMotion={handleToggleMotion}
          t={t}
        />
      </div>
    </>
  )
}
