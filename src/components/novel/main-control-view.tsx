import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowRight, CheckCircle2, CircleAlert, Copy, Flame, Loader2, Play, Save, Square, Sparkles, Wand2 } from "lucide-react"
import { fileExists } from "@/commands/fs"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { WikiReader } from "@/components/editor/wiki-reader"
import {
  buildStageJournalRuntime,
  buildTraceEntries,
  buildTraceSnapshot,
  createMainControlQualityDeps,
  invalidateChapterCache,
  loadConfirmedPlanRecord,
  loadTraceSnapshot,
  resolveDeepChapterRunner,
  resolveWikiPath,
  runMainControlAgent,
  saveTraceSnapshot,
  writeDraft,
  type ConfirmedPlanRecord,
  type ConfirmedPlanSource,
  type DeepChapterDecisionGateKey,
  type DeepChapterGateVerdict,
  type DeepChapterGenerationResult,
  type DraftGateStatus,
  type MainControlResult,
  type MainControlStep,
  type MainControlTraceActivity,
  type MainControlTraceSnapshot,
  type TraceEntry,
  type TraceSnapshotIssue,
  type TraceSnapshotLoad,
} from "@/lib/novel"
import { useWikiStore } from "@/stores/wiki-store"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { resolveAiWorkflowMode } from "@/lib/agent/workflow-mode"
import type { AgentActivityEvent, AgentActivityKind } from "@/lib/agent/types"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { cn, toErrorMessage } from "@/lib/utils"
import { AntigravitySnapshotIngestDialog } from "./antigravity-snapshot-ingest-dialog"
import { ChapterDirectory } from "./chapter-directory"
import { MainControlAutonomyBar } from "./main-control-autonomy-bar"
import { MainControlDraftAdoptBlock } from "./main-control-draft-adopt-block"
import { MainControlGateRerunBlock } from "./main-control-gate-rerun-block"
import { MainControlSettingsBlock } from "./main-control-settings-block"
import { MainControlStepsBlock, STEP_STATUS_BADGE, StepIcon } from "./main-control-steps-block"
import { PipelineMotionView } from "./pipeline-motion-view"
import { ForeshadowingPanel } from "./foreshadowing-panel"
import { WorkHeatmapPanel } from "./work-heatmap-panel"
import { LiveExecutionView } from "./live-execution-view"
import {
  clearMainControlGoalHandoff,
  clearMainControlTabHandoff,
  peekMainControlGoalHandoff,
  peekMainControlTabHandoff,
  type MainControlTab,
} from "./main-control-handoff"

export interface MainControlViewProps {
  /** 项目 id（与其它视图签名一致；路径取 store 里的 project.path）。 */
  projectId?: string
  /** W3-4：是否启用确认式项目生命周期工具（默认 false，需显式 opt-in）。 */
  enableProjectLifecycleTools?: boolean
  /** 是否启用受控 Antigravity (`agy -p`) 子智能体委托工具（默认 false，需显式 opt-in）。 */
  enableAntigravitySubagentTool?: boolean
}

/**
 * 回放态（TASK-014 / F10 + F11 + NF-05；RV-06 加第四态）：轨迹快照读回端的唯一真源。
 *
 * 为什么是多态而不是「null / 对象」二态：空态文案必须能区分
 * 「磁盘上没有快照」与「快照存在、但那一次运行没有阶段事件」。二态下这两种情况渲染
 * 同一句话，读回失败（或字段被丢）就会伪装成「真的没事件」——正是本次要修的假空态。
 * RV-06 再把「读坏了」从「没有」里拆出来：corrupt 不是 missing，前者要说原因。
 *
 * - idle：还没读完（首次挂载），或本次运行已接管、旧快照不再参与展示
 * - missing：磁盘上没有快照（文件不存在）
 * - corrupt：快照存在但读不出来（读失败 / JSON 损坏 / 版本不认识 / entries 非数组）
 * - ready：快照存在，字段原样保留（entries / savedAt + 曾被丢弃的 6 项）
 */
type TraceReplay =
  | { status: "idle" }
  | { status: "missing" }
  | { status: "corrupt"; reason: TraceSnapshotIssue }
  | { status: "ready"; snapshot: MainControlTraceSnapshot }

/** 本次运行「带了一份已保存计划」的事实（RVF-08）：章号 + 来源 + 保存时间。 */
type PlanBlueprintNotice = {
  chapter: number
  source: ConfirmedPlanSource
  /** 旧计划文件没有 savedAt 时为空串（未知，不伪造时间）。 */
  savedAt: string
}

/** 存在仍待人工确认或执行中的步骤时，整控结果与快照均不可提前置 ok=true。 */
function hasPendingControlSteps(steps: MainControlStep[]): boolean {
  return steps.some((step) => step.status === "approval_required" || step.status === "running")
}

/** 读回原因码 → 文案键（固定映射，不用模板字面量拼 key）。 */
const TRACE_SNAPSHOT_ISSUE_KEYS: Record<TraceSnapshotIssue, string> = {
  not_found: "mainControl.traceIssueNotFound",
  read_failed: "mainControl.traceIssueReadFailed",
  invalid_json: "mainControl.traceIssueInvalidJson",
  unknown_version: "mainControl.traceIssueUnknownVersion",
  invalid_entries: "mainControl.traceIssueInvalidEntries",
}

/**
 * RVF-01/RVF-08：计划标识的文案键——**按来源分两套口径**，穷举映射（不用三元拼 key）。
 *
 * `model` 是「模型自拟、未经用户确认」，文案绝不说「已确认」；只有落盘记录真的是
 * `source: "user"`（当前无生产写入点）才配说「用户已确认」。
 */
const PLAN_BLUEPRINT_NOTICE_KEYS: Record<ConfirmedPlanSource, string> = {
  model: "mainControl.planBlueprintLoadedModel",
  user: "mainControl.planBlueprintLoadedUser",
}

/**
 * 计划保存时间 → 展示文本。
 *
 * 旧计划文件（没有 frontmatter）没有 savedAt：说「未知」而不是拿当前时间顶上——
 * 时间戳一旦编造，用户就无法用「这份计划什么时候写的」判断它是否还配得上正文。
 */
function formatPlanSavedAt(savedAt: string, unknownText: string): string {
  const value = savedAt.trim()
  if (!value) return unknownText
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return unknownText
  return at.toLocaleString("zh-CN", { hour12: false })
}

/**
 * 读回结果归一化（RV-06 的兼容口）。
 *
 * 判别式 `{ status, reason?, snapshot? }` 是新契约；但历史调用点/测试注入仍可能直接给
 * 裸快照或 null（旧签名 `MainControlTraceSnapshot | null`）。两者都接受，且绝不把
 * 「坏了」说成「没有」：裸快照只意味着「有」，null 只意味着「没有」。
 */
function normalizeTraceReplay(loaded: unknown): TraceReplay {
  if (loaded === null || loaded === undefined) return { status: "missing" }
  if (typeof loaded === "object" && "status" in loaded) {
    const result = loaded as TraceSnapshotLoad
    if (result.status === "ready" && result.snapshot) {
      return { status: "ready", snapshot: result.snapshot }
    }
    if (result.status === "corrupt") return { status: "corrupt", reason: result.reason ?? "read_failed" }
    return { status: "missing" }
  }
  return { status: "ready", snapshot: loaded as MainControlTraceSnapshot }
}

/** 阶段事件的展示形态：本次运行（AgentActivityEvent）与快照投影（MainControlTraceActivity）合一。 */
interface DisplayActivity {
  key: string
  kind: AgentActivityKind
  title: string
  content: string
}

function upsertStep(prev: MainControlStep[], next: MainControlStep): MainControlStep[] {
  const index = prev.findIndex((step) => step.callId === next.callId)
  if (index < 0) return [...prev, next]
  const copy = [...prev]
  copy[index] = { ...copy[index], ...next }
  return copy
}

/**
 * 「第N章」严格解析（只认带「第…章/节/回」的写法）。
 *
 * 不复用 `extractChapterNumber`：它兜底取文本里任意数字，会把「目标 3000 字」
 * 解析成第 3000 章。章号进生成链是硬输入，宁可认不出（undefined）也不能认错。
 */
function parseChapterNumber(text: string | null | undefined): number | undefined {
  if (!text) return undefined
  const match = text.match(/第\s*(\d+)\s*[章节回]/)
  if (!match?.[1]) return undefined
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 深章门控总体结论 → 文案键。
 *
 * 复用门控重跑块同一组 verdict 措辞（不另造第二套「通过/警告/…」说法）；
 * 结论本身来自 `buildDecisionGates`（门控单一真源），这里只搬运展示。
 */
const DEEP_GATE_VERDICT_KEYS: Record<DeepChapterGateVerdict, string> = {
  pass: "mainControl.draftGatePass",
  warning: "mainControl.draftGateWarning",
  fail: "mainControl.draftGateFail",
  manual_review: "mainControl.draftGateManual",
  pending: "mainControl.draftGatePending",
}

const DEEP_GATE_ORDER: readonly DeepChapterDecisionGateKey[] = ["consistency", "anti_ai", "quality"]

const DEEP_GATE_LABEL_KEYS: Record<DeepChapterDecisionGateKey, string> = {
  consistency: "mainControl.draftGateConsistency",
  anti_ai: "mainControl.draftGateAntiAi",
  quality: "mainControl.draftGateQuality",
}

/**
 * 按真实门控结论推导 `.qm-drafts/` 落盘门禁态（与 decideDraftAdoptionGate 同源，严禁伪造 passed）。
 */
function resolveRealDeepAdoptionGate(output: DeepChapterGenerationResult): DraftGateStatus {
  if (output.partial) return "partial"
  const gates = output.decisionGates
  if (output.manualReviewRequired || gates.overall === "manual_review") return "manual_review"
  const nonBlockingQualityUpgrade =
    gates.consistency.status === "passed" &&
    gates.anti_ai.status === "passed" &&
    gates.quality.status === "failed" &&
    !gates.quality.findings.some((item) => item.severity === "error")
  const hasBlockingQualityError =
    gates.quality.status === "failed" &&
    gates.quality.findings.some((item) => item.severity === "error")
  if (
    gates.consistency.status === "failed" ||
    gates.anti_ai.status === "failed" ||
    hasBlockingQualityError ||
    (gates.overall === "fail" && !nonBlockingQualityUpgrade)
  ) {
    return "blocked"
  }
  if (
    output.finalConsistencyReviewed === true &&
    gates.consistency.status === "passed" &&
    (gates.consistency.verdict === "pass" || gates.consistency.verdict === "warning") &&
    (gates.overall === "pass" || gates.overall === "warning" || nonBlockingQualityUpgrade)
  ) {
    return "passed"
  }
  return "unassessed"
}

/**
 * 阶段事件类别 → 文案键（固定映射表）。
 * 不用模板字面量拼 key（避免把 kind 插进 key 里）：未命中的 kind 会渲染出原始 key，
 * 且 i18n 前缀校验无法覆盖。
 */
const ACTIVITY_KIND_LABEL_KEYS: Partial<Record<AgentActivityKind, string>> = {
  stage_started: "mainControl.activityKindStageStarted",
  stage_output: "mainControl.activityKindStageOutput",
  analysis: "mainControl.activityKindAnalysis",
  extract_result: "mainControl.activityKindExtractResult",
  error: "mainControl.activityKindError",
}

/**
 * 纯内存防重入集：防止自动存草稿异步落盘期间用户并发点击手动保存导致双写 `.qm-drafts/`。
 */
const inFlightDeepAutoSaveOutputs = new WeakSet<DeepChapterGenerationResult>()

/**
 * 主控 Agent 面板（阶段 1）：一句话目标 → 只读工具收集上下文 → 产出草稿。
 *
 * 正式正文不会被直写：写工具走 draftMode，草稿仍需在草稿区确认后才进正式库。
 * 运行轨迹同时进入热力图 session log（`recordModuleHit`）。
 */
export function MainControlView(props: MainControlViewProps = {}) {
  const { t } = useTranslation()
  const [enableProjectLifecycleTools, setEnableProjectLifecycleTools] = useState(() =>
    Boolean(props.enableProjectLifecycleTools),
  )
  useEffect(() => {
    if (props.enableProjectLifecycleTools !== undefined) {
      setEnableProjectLifecycleTools(props.enableProjectLifecycleTools)
    }
  }, [props.enableProjectLifecycleTools])
  const [enableAntigravitySubagentTool, setEnableAntigravitySubagentTool] = useState(() =>
    Boolean(props.enableAntigravitySubagentTool),
  )
  useEffect(() => {
    if (props.enableAntigravitySubagentTool !== undefined) {
      setEnableAntigravitySubagentTool(props.enableAntigravitySubagentTool)
    }
  }, [props.enableAntigravitySubagentTool])
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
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

  /** 落轨迹快照（单一出口）：activities 由调用方给，保证本次运行与采纳后回填同源。 */
  const persistSnapshot = useCallback(
    (input: {
      targetProjectPath?: string
      goal: string
      ok: boolean
      stopReason?: string
      roundsUsed: number
      finalText: string
      steps: readonly MainControlStep[]
      activities: readonly AgentActivityEvent[]
    }) => {
      const targetPath = input.targetProjectPath ?? projectPath
      if (!targetPath) return
      void saveTraceSnapshot(
        targetPath,
        buildTraceSnapshot({
          goal: input.goal,
          ok: input.ok,
          stopReason: input.stopReason,
          roundsUsed: input.roundsUsed,
          finalText: input.finalText,
          steps: input.steps,
          activities: input.activities,
          now: Date.now(),
        }),
      )
    },
    [projectPath],
  )

  // RV-002 ②：运行结束后才发生的观测（记忆回填）也要重落快照，否则回放里看不到。
  useEffect(() => {
    if (!result || extraActivities.length === 0 || resultProjectPathRef.current !== projectPath) return
    persistSnapshot({
      targetProjectPath: projectPath,
      goal,
      ok: result.ok,
      stopReason: result.error,
      roundsUsed: result.roundsUsed,
      finalText: result.finalText,
      steps: result.steps,
      activities: liveActivities,
    })
  }, [liveActivities, extraActivities, goal, persistSnapshot, projectPath, result])
  // 回放：进面板时载入上一次运行的轨迹快照（缺失 / 损坏 / 可用 三态各自成态）。
  // TASK-014：读回端一次补齐 6 项——activities / finalText / goal / ok / stopReason / roundsUsed，
  // 不再只取 entries + savedAt（旧实现把其余字段全部丢弃，回放面板因此显示假空态）。
  // RV-06：读回结果是判别式（missing / corrupt / ready）——「读坏了」不再伪装成「没跑过」。
  useEffect(() => {
    if (!projectPath) return
    let cancelled = false
    void loadTraceSnapshot(projectPath).then((loaded) => {
      if (cancelled) return
      const next = normalizeTraceReplay(loaded)
      if (next.status !== "ready") {
        // missing / corrupt 都不回填 goal、不冒充轨迹；corrupt 额外带原因供文案使用。
        setReplay(next)
        return
      }
      setReplay({ status: "ready", snapshot: next.snapshot })
      // entries 走原有 state（trace）；savedAt 留在 replay.snapshot 上（回放标识用）。
      setTrace(next.snapshot.entries)
      // activities / finalText / ok / stopReason / roundsUsed 不另开 state：
      // 快照对象整体存在 replay 里，由 displayActivities / finalText / finalRoundsUsed /
      // 结论块的 verdict 直接派生——同一份快照只有一个真源，不会出现两份互相打架的副本。
      //
      // goal：只填空的目标——章节页交接/用户已输入的目标优先，回放不得覆盖新意图。
      // RV-12：回填必须可识别（标记 + 执行前二次确认），否则误点「开始执行」= 重跑旧目标。
      if (!goalRef.current.trim() && next.snapshot.goal) {
        applyGoal(next.snapshot.goal)
        setGoalFromReplay(true)
      }
    })
    return () => {
      cancelled = true
    }
  }, [applyGoal, projectPath])

  /**
   * 开始执行（RV-12：以回填目标执行必须二次确认）。
   *
   * `confirmedReplayGoal` 只能由确认按钮传入——输入框里的目标若来自上次运行的回填，
   * 直接点「开始执行」只会展开确认面板，不调模型。写章目标现在会被门控武装，
   * 一次误点就是整章生成，因此这道确认不能省。
   */
  const start = async (options: { confirmedReplayGoal?: boolean } = {}) => {
    const trimmed = goal.trim()
    if (!trimmed || running || deepRunning || busyApprovalCallId !== null) return
    if (goalFromReplay && !options.confirmedReplayGoal) {
      setConfirmReplayGoal(true)
      return
    }
    if (!projectPath) {
      setError(t("mainControl.noProject"))
      return
    }
    setError(null)
    setCancelledAt(null)
    // TASK-005/RVF-08：上一次运行的「带计划」标识不带进这一次（本次读盘结果重新决定）。
    setPlanBlueprintNotice(null)
    const runStartProjectPath = projectPathRef.current
    runGoalRef.current = trimmed
    resultRef.current = null
    resultProjectPathRef.current = runStartProjectPath
    stepsRef.current = []
    setResult(null)
    setSteps([])
    setTrace([])
    setReplay({ status: "idle" })
    setExtraActivities([])
    setMotionOpen(true)
    setRunStartAt(Date.now())
    setRunning(true)
    // 已确认过回填目标：标记与确认面板一并收掉（这一次运行的目标已由用户明示认可）。
    setGoalFromReplay(false)
    setConfirmReplayGoal(false)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const wikiPath = await resolveWikiPath(projectPath, fileExists)
      // 真实依赖装配：六维评分/定向重写走当前 review 模型；深章流水线只在小说模式开启时接线。
      const quality = createMainControlQualityDeps({
        projectPath,
        llmConfig,
        signal: controller.signal,
      })
      const runDeepChapterGeneration = novelMode ? await resolveDeepChapterRunner(novelConfig) : undefined
      // G3：阶段日志装配收敛到共享 helper（与 chat 侧同一语义；关闭时返回 undefined）。
      const stageJournal = buildStageJournalRuntime(
        projectPath,
        novelConfig.stageJournalEnabled,
        novelConfig.journalTtlMs,
      )
      /**
       * TASK-005 + RVF-01：把 `.novel/plans/chapter-<N>.md` 的计划记录（原文 + 来源）
       * 读进闭包，再交给装配层。
       *
       * 为什么必须在这里 await：`getPlanBlueprint` 是**同步签名**（main-control.ts:148），
       * 选项一旦传入，装配层随时可能同步调用它（会话层兜底 + 必调工具兜底都会取），
       * 所以读盘只能发生在 `runMainControlAgent` 之前，选项里给的是已经拿到的值。
       *
       * 章号缺失/非正 → 不读盘：那只会拼出 `chapter-undefined.md` 这类无意义路径，
       * 且读回任何东西都会成为「猜章」的伪造。
       */
      const planChapterNumber =
        typeof currentChapterNumber === "number" &&
        Number.isInteger(currentChapterNumber) &&
        currentChapterNumber > 0
          ? currentChapterNumber
          : undefined
      let planRecord: ConfirmedPlanRecord | undefined
      if (planChapterNumber !== undefined) {
        try {
          planRecord = await loadConfirmedPlanRecord(projectPath, planChapterNumber)
        } catch (err) {
          // 读盘失败不阻塞运行：记 warn + 降级为「本次不带计划」，绝不伪造一份计划顶上。
          console.warn(
            `[main-control-view] 读取第 ${planChapterNumber} 章已保存计划失败，本次不带计划继续`,
            err,
          )
          planRecord = undefined
        }
      }
      if (
        !mountedRef.current ||
        projectPathRef.current !== runStartProjectPath ||
        abortRef.current !== controller ||
        controller.signal.aborted
      ) {
        return
      }
      // RVF-01③：读到记录就带它的原文——但**不当强制约束**：
      // 记录的 source 是 "model"（当前唯一可能值）时，提示词侧按中性口径呈现、UI 也只给
      // 中性标识；这里不把「模型自拟」的任何展示写成用户确认。
      const planBlueprint = planRecord?.plan
      // RVF-08：只陈述事实——有计划就一条中性标识；没有就不提示（首跑是正常态）。
      setPlanBlueprintNotice(
        planRecord && planChapterNumber !== undefined
          ? { chapter: planChapterNumber, source: planRecord.source, savedAt: planRecord.savedAt }
          : null,
      )
      const gateIntent = goalSource === "chapter-draft-handoff" ? "write_chapter" : undefined
      const out = await runMainControlAgent({
        projectPath,
        wikiPath,
        goal: trimmed,
        llmConfig,
        novelConfig,
        buildContextOptions: { offlineMode },
        quality,
        runDeepChapterGeneration,
        aiWorkflowMode: resolveAiWorkflowMode(aiWorkflowMode),
        intentToolMask: true,
        enableStage2WriteTools: true,
        enableClosureTools: true,
        enableProjectLifecycleTools,
        enableAntigravitySubagentTool,
        continueAfterApproval: enableAntigravitySubagentTool,
        stageJournal,
        signal: controller.signal,
        onStep: (step) => {
          if (!mountedRef.current || projectPathRef.current !== runStartProjectPath || abortRef.current !== controller) {
            return
          }
          const nextSteps = upsertStep(stepsRef.current, step)
          stepsRef.current = nextSteps
          setSteps(nextSteps)
        },
        // 装配接口（RV-01/02/03/07/08 四个选项；接口已在 main-control.ts 落地）：
        // - gateIntent：**结构化信号**，绝不用文本正则推断——只有目标确实来自
        //   章节页「生成本章草稿」交接（goalSource）时才要求写章工具，其余不传（undefined）。
        // - novelMode：本组件同一份 store 选择器（也是决定是否注入深章流水线的那个开关），
        //   让「是否注册深章工具」与「门控是否武装」同源。
        // - planExecuteActive：主控无计划确认阶段（计划阶段禁止调该工具），显式给 false。
        // - getPlanBlueprint：从 `.novel/plans/chapter-<N>.md` 读回模型上次在 run_chapter_workflow
        //   的 tool_call 里自带的那份计划原文（TASK-004 的持久化真源，`loadConfirmedPlanRecord`）。
        //   读不到（文件不存在 / 读失败 / 章号缺失）就不传，返回 undefined——不伪造一份空计划。
        //   这里给的是**已读进闭包的值**（同步签名，见上方 planRecord 的读盘位置）。
        //   RVF-01：它的来源是 "model"（模型自拟），所以提示词侧不得标成「用户已确认」，
        //   本面板也只给中性标识（见 planBlueprintNotice）。
        // - getFallbackParams：拿不到就省略对应键（章号只从结构化来源解析，不猜）；
        //   计划与 getPlanBlueprint 同源（同一份闭包值），有才带。
        gateIntent,
        novelMode,
        planExecuteActive: false,
        getPlanBlueprint: () => planBlueprint,
        getFallbackParams: () => ({
          ...(planChapterNumber !== undefined ? { chapterNumber: planChapterNumber } : {}),
          ...(planBlueprint ? { planBlueprint } : {}),
        }),
      })
      if (!mountedRef.current || projectPathRef.current !== runStartProjectPath || abortRef.current !== controller) {
        return
      }
      const hasPendingSteps = hasPendingControlSteps(out.steps)
      const normalizedOut = hasPendingSteps ? { ...out, ok: false } : out
      stepsRef.current = normalizedOut.steps
      resultRef.current = normalizedOut
      resultProjectPathRef.current = runStartProjectPath
      setSteps(normalizedOut.steps)
      setResult(normalizedOut)
      setTrace(buildTraceEntries(normalizedOut.steps))
      setReplay({ status: "idle" })
      if (normalizedOut.drafts.length > 0) {
        bumpDataVersion?.()
      }
      // RV-002：快照消费同一条 activities 通道（本次运行的 stage_output/consensus；
      // 运行后才发生的 ingest 由下方 effect 追加并重落）。
      persistSnapshot({
        targetProjectPath: runStartProjectPath,
        goal: trimmed,
        ok: normalizedOut.ok,
        stopReason: normalizedOut.error,
        roundsUsed: normalizedOut.roundsUsed,
        finalText: normalizedOut.finalText,
        steps: normalizedOut.steps,
        activities: normalizedOut.activities ?? [],
      })
      if (out.error) {
        // 用户亲手点的中止走成功分支回来（runner resolve + error)：以 signal 为准判取消，不进红字失败。
        if (controller.signal.aborted) {
          setCancelledAt(Date.now())
        } else {
          setError(out.error)
        }
      }
    } catch (err) {
      if (!mountedRef.current || projectPathRef.current !== runStartProjectPath || abortRef.current !== controller) {
        return
      }
      // 用户亲手点的中止不算失败：已取消态单独展示不进红字错误。
      if (controller.signal.aborted) {
        setCancelledAt(Date.now())
      } else {
        setError(toErrorMessage(err))
      }
    } finally {
      const isCurrentController = abortRef.current === controller
      if (isCurrentController) {
        abortRef.current = null
      }
      if (mountedRef.current && isCurrentController) {
        setRunning(false)
      }
    }
  }

  const handleApproveStep = async (callId: string) => {
    const preApprovalResult = resultRef.current
    if (
      !preApprovalResult?.approveToolCall ||
      busyApprovalCallId ||
      running ||
      resultProjectPathRef.current !== projectPathRef.current
    ) {
      return
    }
    const approvalStartProjectPath = projectPathRef.current
    const preApprovalSteps = [...stepsRef.current]
    const preApprovalGoal = runGoalRef.current || goalRef.current.trim()
    const preApprovalDeepActivities = [...deepActivities]
    const preApprovalExtraActivities = [...extraActivities]
    const approvedToolName =
      preApprovalSteps.find((item) => item.callId === callId)?.name ?? null
    const isProjectSwitchTool =
      approvedToolName === "project_switch" || approvedToolName === "project_create"
    activeApprovalToolRef.current = approvedToolName
    setBusyApprovalCallId(callId)
    setError(null)
    const approveController = new AbortController()
    abortRef.current = approveController
    try {
      const outcome = await preApprovalResult.approveToolCall(callId, approveController.signal)
      if (!mountedRef.current || abortRef.current !== approveController) return
      if (!isProjectSwitchTool && projectPathRef.current !== approvalStartProjectPath) {
        return
      }
      let updatedSteps = outcome.step ? upsertStep(preApprovalSteps, outcome.step) : preApprovalSteps
      for (const contStep of outcome.continuationSteps ?? []) {
        updatedSteps = upsertStep(updatedSteps, contStep)
      }
      const currentResult = preApprovalResult
      const hasFailedOrCancelled = updatedSteps.some(
        (step) => step.status === "error" || step.status === "cancelled",
      )
      const hasPendingSteps = hasPendingControlSteps(updatedSteps)
      const continuationFinalText = outcome.continuationFinalText?.trim()
      const nextFinalText = continuationFinalText || currentResult.finalText || ""
      const nextRoundsUsed =
        (currentResult.roundsUsed ?? 0) + (outcome.continuationRoundsUsed ?? 0)
      const addedApprovalActivities = [
        ...(outcome.activities ?? []),
        ...(outcome.continuationActivities ?? []),
      ]
      const nextActivities =
        addedApprovalActivities.length > 0
          ? [...(currentResult.activities ?? []), ...addedApprovalActivities]
          : currentResult.activities
      const nextError =
        !outcome.ok && outcome.error
          ? outcome.error
          : outcome.continuationError
            ? outcome.continuationError
            : currentResult.error
      const nextOk =
        !nextError &&
        !hasFailedOrCancelled &&
        !hasPendingSteps &&
        outcome.ok &&
        Boolean(
          currentResult.ok ||
            outcome.approved ||
            (outcome.drafts?.length ?? 0) > 0 ||
            nextFinalText.trim(),
        )
      const nextResult = {
        ...currentResult,
        finalText: nextFinalText,
        roundsUsed: nextRoundsUsed,
        steps: updatedSteps,
        drafts: outcome.drafts ?? currentResult.drafts,
        ok: nextOk,
        error: nextError,
        ...(nextActivities ? { activities: nextActivities } : {}),
      }
      const snapshotActivities =
        preApprovalDeepActivities.length > 0 || preApprovalExtraActivities.length > 0
          ? [...(nextActivities ?? []), ...preApprovalDeepActivities, ...preApprovalExtraActivities]
          : (nextActivities ?? [])
      persistSnapshot({
        targetProjectPath: approvalStartProjectPath,
        goal: preApprovalGoal,
        ok: nextResult.ok,
        stopReason: nextError,
        roundsUsed: nextResult.roundsUsed,
        finalText: nextResult.finalText,
        steps: updatedSteps,
        activities: snapshotActivities,
      })
      if (outcome.approved) {
        bumpDataVersion?.()
      }
      if (projectPathRef.current === approvalStartProjectPath) {
        stepsRef.current = updatedSteps
        resultRef.current = nextResult
        resultProjectPathRef.current = approvalStartProjectPath
        setSteps(updatedSteps)
        setTrace(buildTraceEntries(updatedSteps))
        setResult(nextResult)
        if (nextError && !approveController.signal.aborted && (!outcome.ok || Boolean(outcome.continuationError))) {
          setError(nextError)
        }
      }
    } catch (err) {
      if (
        mountedRef.current &&
        abortRef.current === approveController &&
        projectPathRef.current === approvalStartProjectPath &&
        !approveController.signal.aborted
      ) {
        setError(toErrorMessage(err))
      }
    } finally {
      const isCurrentController = abortRef.current === approveController
      if (isCurrentController) {
        abortRef.current = null
        activeApprovalToolRef.current = null
        if (mountedRef.current) {
          setBusyApprovalCallId(null)
        }
      }
    }
  }

  const handleRejectStep = (callId: string) => {
    if (
      busyApprovalCallId ||
      running ||
      !resultRef.current?.rejectToolCall ||
      resultProjectPathRef.current !== projectPathRef.current
    ) {
      return
    }
    const now = Date.now()
    const reason = t("mainControl.stepRejectedReason")
    resultRef.current.rejectToolCall(callId, reason)
    const nextSteps = stepsRef.current.map((step) =>
      step.callId === callId
        ? { ...step, status: "cancelled" as const, error: reason, finishedAt: now }
        : step,
    )
    stepsRef.current = nextSteps
    setSteps(nextSteps)
    setTrace(buildTraceEntries(nextSteps))
    const currentResult = resultRef.current
    const nextResult = currentResult
      ? { ...currentResult, steps: nextSteps, ok: false, error: currentResult.error ?? reason }
      : null
    resultRef.current = nextResult
    if (nextResult) {
      setResult(nextResult)
    }
    const rejectActivities =
      deepActivities.length > 0 || extraActivities.length > 0
        ? [...(nextResult?.activities ?? []), ...deepActivities, ...extraActivities]
        : (nextResult?.activities ?? [])
    persistSnapshot({
      targetProjectPath: projectPathRef.current,
      goal: runGoalRef.current || goal.trim(),
      ok: false,
      stopReason: nextResult?.error ?? reason,
      roundsUsed: nextResult?.roundsUsed ?? 0,
      finalText: nextResult?.finalText ?? "",
      steps: nextSteps,
      activities: rejectActivities,
    })
  }

  const stop = () => {
    abortRef.current?.abort()
    // 深章入口与主控 Agent 共用同一个「中止」出口（两条都在跑时一起停）。
    const now = Date.now()
    if (deepRunning) {
      useMainControlRuntimeStore.getState().abortDeepRun(now)
    }
    const ownsCurrentProject = resultProjectPathRef.current === projectPathRef.current
    if (ownsCurrentProject) {
      const cancelReason = t("mainControl.stepCancelledReason")
      let changed = false
      const nextSteps = stepsRef.current.map((step) => {
        if (step.status !== "running" && step.status !== "approval_required") {
          return step
        }
        changed = true
        resultRef.current?.rejectToolCall?.(step.callId, cancelReason)
        return {
          ...step,
          status: "cancelled" as const,
          error: step.error ?? cancelReason,
          finishedAt: now,
        }
      })
      if (changed) {
        stepsRef.current = nextSteps
        setSteps(nextSteps)
        setTrace(buildTraceEntries(nextSteps))
        const currentResult = resultRef.current
        const nextResult = currentResult
          ? { ...currentResult, steps: nextSteps, ok: false, error: currentResult.error ?? cancelReason }
          : null
        resultRef.current = nextResult
        if (nextResult) {
          setResult(nextResult)
        }
        const stopActivities =
          deepActivities.length > 0 || extraActivities.length > 0
            ? [...(nextResult?.activities ?? []), ...deepActivities, ...extraActivities]
            : (nextResult?.activities ?? [])
        persistSnapshot({
          targetProjectPath: projectPathRef.current,
          goal: runGoalRef.current || goal.trim(),
          ok: false,
          stopReason: nextResult?.error ?? cancelReason,
          roundsUsed: nextResult?.roundsUsed ?? 0,
          finalText: nextResult?.finalText ?? "",
          steps: nextSteps,
          activities: stopActivities,
        })
      }
    }
    setRunning(false)
    setCancelledAt(now)
  }

  /**
   * R03=a（TASK-008）+ P0-04：显式「跑深章」入口（纯内存 store 切页保活）。
   *
   * 为什么不是「拼一句目标再跑 Agent」：主控里的 `run_chapter_workflow` 是模型自觉调用的工具，
   * 没有任何确定性保证（F23：正文生成无独立入口）。这里直接走 `start()` 用的同一条两步路径——
   * `resolveDeepChapterRunner(novelConfig)` → `runDeepChapterGeneration`——把「跑不跑深章」
   * 从模型判断变成用户点击；共识/单模型入口选择仍归 `resolveDeepChapterRunner`，
   * 门控仍归 `buildDecisionGates`（不另开生成路径、不另立门控）。
   *
   * 硬边界：产物只进内存 store 展示，**点击「跑深章」路径零写盘**；
   * 只有用户显式点「一键存入草稿箱」才按真实门控状态写 `.qm-drafts/`，
   * 采纳仍是草稿区的两步确认，`draft-manager` 的 `if (!input.confirmed) throw` 原样生效。
   */
  const startDeepChapter = async () => {
    // 防重入：状态位 + 按钮 disabled 双保险（深章跑一次可能几十分钟，重入会双跑同一章）。
    if (deepRunning || running || busyApprovalCallId !== null) return
    if (!projectPath) {
      setError(t("mainControl.noProject"))
      return
    }
    // 目标空也允许跑：以「当前章节 + 当前目标字数」为输入，userRequest 用中性兜底文案。
    const userRequest = goal.trim() || t("mainControl.deepChapterGoalFallback")
    setError(null)
    setCancelledAt(null)
    setDeepSaveNote(null)
    setDeepCopyNote(null)
    setDeepGatesOpen(false)
    const controller = new AbortController()
    const runtime = useMainControlRuntimeStore.getState()
    runtime.beginDeepRun({
      projectPath,
      chapterNumber: currentChapterNumber,
      controller,
      startedAt: Date.now(),
    })
    try {
      // 与 start() 同一行代码语义：按开关取入口（共识版/单模型版），再跑深章流水线。
      const runDeepChapterGeneration = await resolveDeepChapterRunner(novelConfig)
      // G3：阶段日志装配与主控 Agent 共用同一 helper（同一开关与 TTL 语义）。
      const stageJournal = buildStageJournalRuntime(
        projectPath,
        novelConfig.stageJournalEnabled,
        novelConfig.journalTtlMs,
      )
      const out = await runDeepChapterGeneration(
        {
          projectPath,
          userRequest,
          chapterNumber: currentChapterNumber,
          llmConfig,
          novelConfig,
          // 54⑧ 题材透传（undefined → 生成链零行为变更，与 run_chapter_workflow 同口径）。
          genre: novelConfig.genre,
          ...(stageJournal ? { stageJournal } : {}),
        },
        {
          // 阶段产出进主控同一条 activities 通道（与 run_chapter_workflow 的 onThinking 同口径）。
          onThinking: (content) => {
            const body = content.trim()
            if (!body) return
            const timestamp = Date.now()
            useMainControlRuntimeStore.getState().appendDeepActivity(controller, {
              id: `main_control_deep_chapter:thinking:${timestamp}`,
              stageId: "main_control_deep_chapter",
              kind: "stage_output",
              title: t("mainControl.deepChapterActivityTitle"),
              content: body.length > 240 ? `${body.slice(0, 240)}…` : body,
              timestamp,
            })
          },
        },
        undefined,
        controller.signal,
        // 共识轨迹同一条通道（单模型 runner 忽略第 5 参，与工具路径一致）。
        (trace) => {
          const timestamp = Date.now()
          const parts = [
            `${t("mainControl.consensusSeatCount")}: ${trace.seatCount}`,
            `${t("mainControl.consensusDebateRounds")}: ${trace.debateRounds}`,
            `${t("mainControl.consensusWinner")}: ${trace.winner}`,
          ]
          useMainControlRuntimeStore.getState().appendDeepActivity(controller, {
            id: `consensus_writing:${timestamp}`,
            stageId: "consensus_writing",
            kind: "analysis",
            title: t("mainControl.consensusTitle"),
            content: parts.join(" · "),
            timestamp,
          })
        },
      )
      useMainControlRuntimeStore.getState().finishDeepRunSuccess(controller, out)

      // TASK-007：深章完成后幂等自动落盘至 `.qm-drafts/`（仅写草稿箱，绝不调 adoptMainControlDraft）。
      const postFinishState = useMainControlRuntimeStore.getState()
      if (
        !controller.signal.aborted &&
        postFinishState.deepOutput === out &&
        postFinishState.deepSavedDraftId === null &&
        projectPath &&
        !inFlightDeepAutoSaveOutputs.has(out)
      ) {
        inFlightDeepAutoSaveOutputs.add(out)
        setDeepSavingDraft(true)
        const targetChapter = postFinishState.deepChapterNumber ?? currentChapterNumber
        const chapterName = targetChapter
          ? `第${targetChapter}章`
          : goal.trim().slice(0, 30) || t("mainControl.deepChapterOutputTitle")
        const adoptionGate = resolveRealDeepAdoptionGate(out)
        try {
          const saved = await writeDraft(projectPath, chapterName, out.finalContent, {
            partial: out.partial,
            adoptionGate,
            sourceConversationId: "main-control:deep-chapter",
          })
          const afterSaveState = useMainControlRuntimeStore.getState()
          if (
            mountedRef.current &&
            projectPathRef.current === projectPath &&
            !controller.signal.aborted &&
            afterSaveState.deepOutput === out &&
            afterSaveState.deepSavedDraftId === null
          ) {
            if (saved?.id) {
              afterSaveState.markDeepDraftSaved(out, saved.id)
              bumpDataVersion?.()
            } else {
              afterSaveState.markDeepAutoSaveError(
                out,
                t("mainControl.deepChapterSaveDraftFailed", { message: "empty draft id" }),
              )
            }
          }
        } catch (saveErr) {
          const afterErrState = useMainControlRuntimeStore.getState()
          if (
            mountedRef.current &&
            projectPathRef.current === projectPath &&
            !controller.signal.aborted &&
            afterErrState.deepOutput === out &&
            afterErrState.deepSavedDraftId === null
          ) {
            afterErrState.markDeepAutoSaveError(
              out,
              t("mainControl.deepChapterSaveDraftFailed", { message: toErrorMessage(saveErr) }),
            )
          }
        } finally {
          inFlightDeepAutoSaveOutputs.delete(out)
          if (
            mountedRef.current &&
            projectPathRef.current === projectPath &&
            useMainControlRuntimeStore.getState().deepOutput === out
          ) {
            setDeepSavingDraft(false)
          }
        }
      }
    } catch (err) {
      // 用户亲手中止不算失败（与主控 Agent 同一判定：以 signal 为准）。
      if (controller.signal.aborted) {
        useMainControlRuntimeStore.getState().finishDeepRunCancelled(controller, Date.now())
      } else {
        useMainControlRuntimeStore
          .getState()
          .finishDeepRunError(
            controller,
            t("mainControl.deepChapterFailed", { message: toErrorMessage(err) }),
          )
      }
    }
  }

  const handleSaveDeepOutputToDrafts = async () => {
    const saveStartProjectPath = projectPathRef.current
    if (
      !deepOutput ||
      !saveStartProjectPath ||
      deepSavingDraft ||
      deepSavedDraftId !== null ||
      inFlightDeepAutoSaveOutputs.has(deepOutput)
    ) {
      return
    }
    const targetOutput = deepOutput
    inFlightDeepAutoSaveOutputs.add(targetOutput)
    setDeepSavingDraft(true)
    setDeepSaveNote(null)
    try {
      const targetChapter = deepChapterNumber ?? currentChapterNumber
      const chapterName = targetChapter
        ? `第${targetChapter}章`
        : goalRef.current.trim().slice(0, 30) || t("mainControl.deepChapterOutputTitle")
      const adoptionGate = resolveRealDeepAdoptionGate(targetOutput)
      const saved = await writeDraft(saveStartProjectPath, chapterName, targetOutput.finalContent, {
        partial: targetOutput.partial,
        adoptionGate,
        sourceConversationId: "main-control:deep-chapter",
      })
      const currentState = useMainControlRuntimeStore.getState()
      if (
        mountedRef.current &&
        projectPathRef.current === saveStartProjectPath &&
        currentState.deepOutput === targetOutput
      ) {
        if (saved?.id) {
          currentState.markDeepDraftSaved(targetOutput, saved.id)
          bumpDataVersion?.()
        } else {
          const errText = t("mainControl.deepChapterSaveDraftFailed", { message: "empty draft id" })
          currentState.markDeepAutoSaveError(targetOutput, errText)
          setDeepSaveNote({ text: errText, isError: true })
        }
      }
    } catch (err) {
      const errState = useMainControlRuntimeStore.getState()
      if (
        mountedRef.current &&
        projectPathRef.current === saveStartProjectPath &&
        errState.deepOutput === targetOutput
      ) {
        const errText = t("mainControl.deepChapterSaveDraftFailed", { message: toErrorMessage(err) })
        errState.markDeepAutoSaveError(targetOutput, errText)
        setDeepSaveNote({
          text: errText,
          isError: true,
        })
      }
    } finally {
      inFlightDeepAutoSaveOutputs.delete(targetOutput)
      if (
        mountedRef.current &&
        projectPathRef.current === saveStartProjectPath &&
        useMainControlRuntimeStore.getState().deepOutput === targetOutput
      ) {
        setDeepSavingDraft(false)
      }
    }
  }

  const handleCopyDeepOutput = async () => {
    if (!deepOutput) return
    const copyStartProjectPath = projectPathRef.current
    const targetOutput = deepOutput
    setDeepCopyNote(null)
    try {
      await navigator.clipboard.writeText(targetOutput.finalContent)
      if (
        mountedRef.current &&
        projectPathRef.current === copyStartProjectPath &&
        useMainControlRuntimeStore.getState().deepOutput === targetOutput
      ) {
        setDeepCopyNote(t("mainControl.deepChapterCopied"))
      }
    } catch (err) {
      if (
        mountedRef.current &&
        projectPathRef.current === copyStartProjectPath &&
        useMainControlRuntimeStore.getState().deepOutput === targetOutput
      ) {
        setDeepCopyNote(t("mainControl.deepChapterCopyFailed", { message: toErrorMessage(err) }))
      }
    }
  }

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
        <div className="flex flex-col gap-1.5">
          <label
            className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
            data-testid="main-control-project-lifecycle-optin"
          >
            <input
              type="checkbox"
              checked={enableProjectLifecycleTools}
              disabled={running || deepRunning}
              onChange={(e) => setEnableProjectLifecycleTools(e.target.checked)}
              data-testid="main-control-project-lifecycle-toggle"
              className="h-3.5 w-3.5 rounded border-border"
            />
            <span>{t("mainControl.projectLifecycleOptIn")}</span>
          </label>
          <label
            className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
            data-testid="main-control-antigravity-subagent-optin"
          >
            <input
              type="checkbox"
              checked={enableAntigravitySubagentTool}
              disabled={running || deepRunning}
              onChange={(e) => setEnableAntigravitySubagentTool(e.target.checked)}
              data-testid="main-control-antigravity-subagent-toggle"
              className="h-3.5 w-3.5 rounded border-border"
            />
            <span>{t("mainControl.antigravitySubagentOptIn")}</span>
          </label>
        </div>
      ) : null}

      {tab === "run" && <MainControlSettingsBlock />}

      {/* R03=a + P0-04：深章产出切页保活展示；点击「一键存入草稿箱」按真实门控落 .qm-drafts/，绝不直写正式章。 */}
      {tab === "run" && deepOutput ? (
        <div className="rounded-lg border p-2" data-testid="main-control-deep-output">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex flex-wrap items-center gap-2 text-xs font-semibold">
              {t("mainControl.deepChapterOutputTitle")}
              <span
                className="rounded border px-1 text-xs font-normal text-muted-foreground"
                data-testid="main-control-deep-verdict"
              >
                {t(DEEP_GATE_VERDICT_KEYS[deepOutput.decisionGates.overall])}
              </span>
              {displayDeepChapter ? (
                <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-deep-chapter">
                  {t("mainControl.deepChapterChapterLabel", { chapter: displayDeepChapter })}
                </span>
              ) : null}
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {deepSavedDraftId ? (
                <button
                  type="button"
                  data-testid="main-control-deep-goto-drafts"
                  onClick={() => setTab("drafts")}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <ArrowRight className="h-3 w-3" aria-hidden="true" />
                  {t("mainControl.deepChapterGotoDrafts")}
                </button>
              ) : null}
              <button
                type="button"
                disabled={deepSavingDraft || !projectPath || deepSavedDraftId !== null}
                data-testid="main-control-deep-save-draft"
                onClick={() => void handleSaveDeepOutputToDrafts()}
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium disabled:opacity-40",
                  deepSavedDraftId !== null
                    ? "border-border bg-muted text-muted-foreground"
                    : "border-primary bg-primary text-primary-foreground hover:bg-primary/90",
                )}
              >
                {deepSavingDraft ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : deepSavedDraftId !== null ? (
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <Save className="h-3 w-3" aria-hidden="true" />
                )}
                {deepSavingDraft
                  ? t("mainControl.deepChapterSavingDraft")
                  : deepSavedDraftId !== null
                    ? t("mainControl.deepChapterAlreadySaved")
                    : deepAutoSaveError !== null
                      ? t("mainControl.deepChapterRetrySaveToDrafts")
                      : t("mainControl.deepChapterSaveToDrafts")}
              </button>
              <button
                type="button"
                data-testid="main-control-deep-copy"
                onClick={() => void handleCopyDeepOutput()}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground hover:bg-accent"
              >
                <Copy className="h-3 w-3" aria-hidden="true" />
                {t("mainControl.deepChapterCopyFull")}
              </button>
              <button
                type="button"
                aria-expanded={deepGatesOpen}
                data-testid="main-control-deep-gates-toggle"
                onClick={() => setDeepGatesOpen((open) => !open)}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground hover:bg-accent"
              >
                {deepGatesOpen
                  ? t("mainControl.deepChapterHideGateDetails")
                  : t("mainControl.deepChapterViewGateDetails")}
              </button>
            </div>
          </div>
          {deepSavedDraftId ? (
            <p
              role="status"
              data-testid="main-control-deep-save-status"
              className="mb-1 text-xs text-success-foreground"
            >
              {t("mainControl.deepChapterAutoSavedToDrafts", { id: deepSavedDraftId })}
            </p>
          ) : deepAutoSaveError ? (
            <p
              role="alert"
              data-testid="main-control-deep-save-status"
              className="mb-1 text-xs text-destructive"
            >
              {deepAutoSaveError}
            </p>
          ) : deepSaveNote ? (
            <p
              role={deepSaveNote.isError ? "alert" : "status"}
              data-testid="main-control-deep-save-status"
              className={cn(
                "mb-1 text-xs",
                deepSaveNote.isError ? "text-destructive" : "text-success-foreground",
              )}
            >
              {deepSaveNote.text}
            </p>
          ) : null}
          {deepCopyNote ? (
            <p role="status" data-testid="main-control-deep-copy-status" className="mb-1 text-xs text-muted-foreground">
              {deepCopyNote}
            </p>
          ) : null}
          {deepOutput.partial ? (
            <p className="text-xs text-warning-foreground" data-testid="main-control-deep-partial">
              {t("mainControl.deepChapterPartial", { reason: deepOutput.partialReason ?? "" })}
            </p>
          ) : null}
          {deepOutput.manualReviewRequired ? (
            <p className="text-xs text-warning-foreground" data-testid="main-control-deep-manual-review">
              {t("mainControl.deepChapterManualReview")}
            </p>
          ) : null}
          {deepGatesOpen ? (
            <div
              data-testid="main-control-deep-gates-panel"
              className="my-2 space-y-1.5 rounded-md border border-border/70 bg-muted/30 p-2 text-xs"
            >
              {DEEP_GATE_ORDER.map((gateKey) => {
                const gate = deepOutput.decisionGates[gateKey]
                return (
                  <div
                    key={gateKey}
                    data-testid={`main-control-deep-gate-detail-${gateKey}`}
                    className="rounded border border-border/50 bg-background/80 p-1.5"
                  >
                    <div className="flex items-center gap-2 font-medium">
                      <span>{t(DEEP_GATE_LABEL_KEYS[gateKey])}</span>
                      <span
                        className={
                          gate.status === "passed"
                            ? "text-success"
                            : gate.status === "failed"
                              ? "text-destructive"
                              : "text-muted-foreground"
                        }
                      >
                        {t(DEEP_GATE_VERDICT_KEYS[gate.verdict])}
                      </span>
                      <span className="text-muted-foreground">· {gate.findings.length}</span>
                    </div>
                    {gate.findings.length === 0 ? (
                      <p className="mt-0.5 text-muted-foreground">{t("mainControl.deepChapterNoFindings")}</p>
                    ) : (
                      <ul className="mt-1 space-y-0.5">
                        {gate.findings.map((finding, idx) => (
                          <li key={`${gateKey}-${idx}`} className="text-muted-foreground">
                            <span className="mr-1 font-medium uppercase text-foreground">
                              [{finding.severity}]
                            </span>
                            <span className="text-foreground">{finding.message}</span>
                            {finding.suggestion ? (
                              <span className="ml-1 text-success-foreground">{finding.suggestion}</span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )
              })}
            </div>
          ) : null}
          <WikiReader body={deepOutput.finalContent} />
          <p className="mt-1 text-xs text-muted-foreground" data-testid="main-control-deep-output-hint">
            {deepSavedDraftId
              ? t("mainControl.deepChapterAutoSavedHint", { id: deepSavedDraftId })
              : t("mainControl.deepChapterOutputHint")}
          </p>
        </div>
      ) : null}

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
            <PipelineMotionView
              projectPath={projectPath}
              traceEntries={(steps.length > 0 ? liveTrace : trace).length > 0 ? (steps.length > 0 ? liveTrace : trace) : undefined}
            />
          </div>
        ) : null}
      </div>
      )}

      {tab === "run" && (
      <div className="rounded-lg border p-2" data-testid="main-control-activities">
        <h3 className="mb-1 flex flex-wrap items-center gap-2 text-xs font-semibold">
          {t("mainControl.activitiesTitle", { count: displayActivities.length })}
          {replaySnapshot ? (
            <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-activities-replay">
              {t("mainControl.traceReplay")}
            </span>
          ) : null}
        </h3>
        {novelConfig.stageJournalEnabled === false ? (
          <p className="text-xs text-muted-foreground" data-testid="main-control-stage-journal-off">
            {t("mainControl.stageJournalOff")}
          </p>
        ) : null}
        {displayActivities.length === 0 ? (
          // TASK-014 / RV-06：四种「空」必须说成四件事——快照不存在 / 快照损坏 /
          // 快照存在但那次没有阶段事件 / 本次运行没有阶段事件。
          <p className="text-xs text-muted-foreground" data-testid="main-control-activities-empty">
            {t(activitiesEmptyKey)}
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {displayActivities.map((activity) => (
              <li key={activity.key} className="text-xs" data-testid={`main-control-activity-${activity.kind}`}>
                <span className="mr-1 font-medium">
                  {ACTIVITY_KIND_LABEL_KEYS[activity.kind]
                    ? t(ACTIVITY_KIND_LABEL_KEYS[activity.kind] as string)
                    : activity.kind}
                </span>
                <span className="text-muted-foreground">{activity.title}</span>
                {activity.content ? (
                  <span className="ml-1 text-muted-foreground">
                    {activity.content.length > 240 ? `${activity.content.slice(0, 240)}…` : activity.content}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
      )}

      {tab === "run" && (
      <div className="rounded-lg border p-2" data-testid="main-control-trace">
        <h3 className="mb-1 flex items-center gap-2 text-xs font-semibold">
          {t("mainControl.traceTitle", { count: trace.length })}
          {replaySnapshot ? (
            <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-trace-replay">
              {t("mainControl.traceReplay")}
            </span>
          ) : null}
        </h3>
        {trace.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="main-control-trace-empty">
            {t(traceEmptyKey)}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {trace.map((entry) => {
              const open = expanded.includes(entry.callId)
              return (
                <li
                  key={entry.callId}
                  className="rounded-md border border-border/60 p-1.5"
                  data-testid={`main-control-trace-entry-${entry.name}`}
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() =>
                      setExpanded((prev) =>
                        prev.includes(entry.callId)
                          ? prev.filter((id) => id !== entry.callId)
                          : [...prev, entry.callId],
                      )
                    }
                    data-testid={`main-control-trace-toggle-${entry.name}`}
                    className="flex w-full flex-wrap items-center gap-1.5 text-left text-xs"
                  >
                    <StepIcon status={entry.status} />
                    <span className="font-medium">{entry.title}</span>
                    <code className="text-xs text-muted-foreground">{entry.name}</code>
                    <span
                      data-testid={`main-control-trace-status-${entry.callId}`}
                      data-status={entry.status}
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STEP_STATUS_BADGE[entry.status].className}`}
                    >
                      {t(STEP_STATUS_BADGE[entry.status].key)}
                    </span>
                    {entry.durationMs !== undefined ? (
                      <span className="text-xs text-muted-foreground">
                        {t("mainControl.traceDuration", { ms: entry.durationMs })}
                      </span>
                    ) : null}
                    <span className="ml-auto text-xs text-primary">
                      {open ? t("mainControl.traceHideRaw") : t("mainControl.traceShowRaw")}
                    </span>
                  </button>
                  <p className="mt-0.5 text-xs text-muted-foreground">{entry.summary}</p>
                  <p className="text-xs text-muted-foreground" data-testid={`main-control-trace-input-${entry.name}`}>
                    {t("mainControl.traceInput", { input: entry.input })}
                  </p>
                  {entry.error ? (
                    <p className="text-xs text-destructive">
                      {t("mainControl.traceFailure", { reason: entry.error })}
                    </p>
                  ) : null}
                  {entry.details.length > 0 ? (
                    <ul className="mt-0.5 flex flex-col gap-0.5">
                      {entry.details.map((detail, index) => (
                        <li key={`${detail.label}-${index}`} className="text-xs text-muted-foreground">
                          {detail.label}：{detail.value}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {open ? (
                    <pre
                      className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-1 text-xs"
                      data-testid={`main-control-trace-raw-${entry.name}`}
                    >
                      {(entry.error ?? entry.result ?? t("mainControl.traceNoResult")).slice(0, 4000)}
                    </pre>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </div>
      )}

      {tab === "drafts" && (
      <div className="rounded-lg border p-2" data-testid="main-control-drafts">
        <h3 className="mb-1 text-xs font-semibold">{t("mainControl.draftsTitle")}</h3>
        {!result || result.drafts.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("mainControl.draftHint")}</p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {result.drafts.map((draft) => (
              <li key={draft.id} className="flex items-center gap-2 text-xs">
                <span className="text-primary">{draft.chapterName || draft.id}</span>
                {draft.words ? (
                  <span className="text-muted-foreground">
                    {t("mainControl.draftWords", { count: draft.words })}
                  </span>
                ) : null}
                <code className="truncate text-xs text-muted-foreground">{draft.id}</code>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-1 text-xs text-muted-foreground" data-testid="main-control-draft-hint">
          {t("mainControl.draftAcceptHint")}
        </p>
        {/* F1a：采纳不再只是提示——走 adoptMainControlDraft（accept seam = acceptChapterDraft），
            两步确认原样保留：先展开确认面板，第二步才写盘。 */}
        {projectPath ? (
          <MainControlDraftAdoptBlock
            projectPath={projectPath}
            selectedFile={selectedFile}
            onActivityEvent={(event) => setExtraActivities((prev) => [...prev, event])}
            onOpenGateRerun={() => setTab("live")}
            onOpenExtractSettings={() => {
              setActiveSettingsCategory?.("novel")
              setActiveView?.("settings")
            }}
            onOpenSnapshotIngest={() => setSnapshotIngestOpen(true)}
            onAdopted={handleDraftAdopted}
          />
        ) : null}
      </div>
      )}

      {tab === "context" && (
        <div className="rounded-lg border p-2" data-testid="main-control-chapter-directory">
        <ChapterDirectory />
      </div>
      )}

      {tab === "context" && (
      <div className="rounded-lg border p-2" data-testid="main-control-foreshadowing">
        <ForeshadowingPanel />
      </div>
      )}

      {tab === "context" && (
      <div className="rounded-lg border p-2" data-testid="main-control-work-heatmap">
        {/* 动态工作热力图：实时看「跑到哪个阶段 / 卡在哪 / 每阶段烧了多少」，真源是 status.json 的 stage_metrics；不再多开一页。 */}
        <WorkHeatmapPanel />
      </div>
      )}

      {tab === "live" && projectPath ? (
        <div className="flex flex-col gap-2">
          {/* F1b：门控重跑（判定唯一真源 buildDecisionGates；未评估落 skipped 不落 pass）。 */}
          <MainControlGateRerunBlock projectPath={projectPath} />
          <div className="rounded-lg border p-2" data-testid="main-control-live">
            <LiveExecutionView projectPath={projectPath} />
          </div>
        </div>
      ) : null}

      {tab === "run" && (result?.finalText || replaySnapshot) ? (
      <div className="rounded-lg border p-2" data-testid="main-control-final">
          <h3 className="mb-1 flex flex-wrap items-center gap-2 text-xs font-semibold">
            {t("mainControl.finalTitle")}
            {!result && replaySnapshot ? (
              <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-final-replay">
                {t("mainControl.traceReplay")}
              </span>
            ) : null}
          </h3>
          {finalText ? (
            <WikiReader body={finalText} />
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="main-control-final-empty">
              {t("mainControl.traceNoResult")}
            </p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {t("mainControl.roundsUsed", { count: finalRoundsUsed })}
          </p>
          {/* 回放：ok / stopReason 也在结论里可观测（不只看得到终稿）。 */}
          {replaySnapshot && replayVerdictKey ? (
            <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs" data-testid="main-control-replay-verdict">
              <span className={replayVerdictTone}>{t(replayVerdictKey)}</span>
              {replaySnapshot.stopReason ? (
                <span className="text-muted-foreground" data-testid="main-control-replay-stop-reason">
                  {t("mainControl.replayStopReason", { reason: replaySnapshot.stopReason })}
                </span>
              ) : null}
            </p>
          ) : null}
        </div>
      ) : null}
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
