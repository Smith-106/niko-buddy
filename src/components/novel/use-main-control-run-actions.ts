import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { fileExists } from "@/commands/fs"
import type { AgentActivityEvent } from "@/lib/agent/types"
import { resolveAiWorkflowMode } from "@/lib/agent/workflow-mode"
import { buildMaxRoundsContinuationGoal, buildTraceEntries, buildTraceSnapshot, clampMainControlMaxRounds, createMainControlQualityDeps, loadConfirmedPlanRecord, loadTraceSnapshot, normalizeMainControlAutonomyMode, resolveCanonicalProjectLifecycleAction, resolveDeepChapterRunner, resolveWikiPath, runMainControlAgent, saveTraceSnapshot } from "@/lib/novel/control-plane"
import { buildStageJournalRuntime, type NovelTaskIntent } from "@/lib/novel/pipeline"
import type { ConfirmedPlanRecord, MainControlResult, MainControlStep, TraceEntry } from "@/lib/novel/control-plane"
import { redactLogText, toErrorMessage } from "@/lib/utils"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import type { WikiState } from "@/stores/wiki-store"
import {
  hasPendingControlSteps,
  normalizeTraceReplay,
  upsertStep,
  type PlanBlueprintNotice,
  type TraceReplay,
} from "./main-control-view-helpers"

export interface UseMainControlRunActionsParams {
  abortRef: RefObject<AbortController | null>
  activeApprovalToolRef: RefObject<string | null>
  aiWorkflowMode: ReturnType<typeof resolveAiWorkflowMode>
  applyGoal: (value: string) => void
  bumpDataVersion: () => void
  busyApprovalCallId: string | null
  currentChapterNumber: number | undefined
  deepActivities: AgentActivityEvent[]
  deepRunning: boolean
  enableAntigravitySubagentTool: boolean
  enableProjectLifecycleTools: boolean
  enableUserMcpTools?: boolean
  extraActivities: AgentActivityEvent[]
  goal: string
  goalFromReplay: boolean
  goalRef: RefObject<string>
  goalSource: "chapter-draft-handoff" | "user-input"
  liveActivities: AgentActivityEvent[]
  llmConfig: WikiState["llmConfig"]
  mountedRef: RefObject<boolean>
  novelConfig: WikiState["novelConfig"]
  novelMode: boolean
  offlineMode: boolean
  projectPath: string
  projectPathRef: RefObject<string>
  result: MainControlResult | null
  resultProjectPathRef: RefObject<string | null>
  resultRef: RefObject<MainControlResult | null>
  runGoalRef: RefObject<string>
  running: boolean
  setBusyApprovalCallId: Dispatch<SetStateAction<string | null>>
  setCancelledAt: Dispatch<SetStateAction<number | null>>
  setConfirmReplayGoal: Dispatch<SetStateAction<boolean>>
  setError: Dispatch<SetStateAction<string | null>>
  setExtraActivities: Dispatch<SetStateAction<AgentActivityEvent[]>>
  setGoalFromReplay: Dispatch<SetStateAction<boolean>>
  setMotionOpen: Dispatch<SetStateAction<boolean>>
  setPlanBlueprintNotice: Dispatch<SetStateAction<PlanBlueprintNotice | null>>
  setReplay: Dispatch<SetStateAction<TraceReplay>>
  setResult: Dispatch<SetStateAction<MainControlResult | null>>
  setRunStartAt: Dispatch<SetStateAction<number | null>>
  setRunning: Dispatch<SetStateAction<boolean>>
  setSteps: Dispatch<SetStateAction<MainControlStep[]>>
  setTrace: Dispatch<SetStateAction<TraceEntry[]>>
  stepsRef: RefObject<MainControlStep[]>
  t: TFunction
}

type PersistSnapshotInput = {
  targetProjectPath?: string
  goal: string
  ok: boolean
  stopReason?: string
  roundsUsed: number
  finalText: string
  steps: readonly MainControlStep[]
  activities: readonly AgentActivityEvent[]
}

type PersistSnapshotFn = (input: PersistSnapshotInput) => void

function mergeSnapshotActivities(
  base: readonly AgentActivityEvent[] | undefined,
  deep: readonly AgentActivityEvent[],
  extra: readonly AgentActivityEvent[],
): AgentActivityEvent[] {
  if (deep.length > 0 || extra.length > 0) {
    return [...(base ?? []), ...deep, ...extra]
  }
  return [...(base ?? [])]
}

function resolveValidPlanChapter(currentChapterNumber: number | undefined): number | undefined {
  return typeof currentChapterNumber === "number" &&
    Number.isInteger(currentChapterNumber) &&
    currentChapterNumber > 0
    ? currentChapterNumber
    : undefined
}

/**
 * TASK-005 + RVF-01：把 `.novel/plans/chapter-<N>.md` 的计划记录读进闭包。
 * 读盘失败不阻塞运行：记 warn + 降级为「本次不带计划」，绝不伪造一份计划顶上。
 */
async function loadOptionalPlanRecord(
  projectPath: string,
  planChapterNumber: number | undefined,
): Promise<ConfirmedPlanRecord | undefined> {
  if (planChapterNumber === undefined) return undefined
  try {
    return await loadConfirmedPlanRecord(projectPath, planChapterNumber)
  } catch (err) {
    console.warn(
      `[main-control-view] Failed to load saved plan for chapter ${planChapterNumber}; continuing without plan`,
      redactLogText(toErrorMessage(err)),
    )
    return undefined
  }
}

function isApprovalContextActive(
  params: Pick<UseMainControlRunActionsParams, "mountedRef" | "projectPathRef" | "abortRef">,
  expectedProjectPath: string,
  controller: AbortController,
): boolean {
  return (
    Boolean(params.mountedRef.current) &&
    params.projectPathRef.current === expectedProjectPath &&
    params.abortRef.current === controller
  )
}

function isMainRunContextActive(expectedProjectPath: string, controller: AbortController): boolean {
  return useMainControlRuntimeStore.getState().isMainRunActive(controller, expectedProjectPath)
}

function resetStateForRunStart(
  params: UseMainControlRunActionsParams,
  trimmedGoal: string,
  runStartProjectPath: string,
  preserveBaseGoal = false,
): AbortController {
  const controller = new AbortController()
  useMainControlRuntimeStore.getState().beginMainRun({
    projectPath: runStartProjectPath,
    goal: trimmedGoal,
    controller,
    preserveBaseGoal,
  })
  if (!preserveBaseGoal || !params.runGoalRef.current.trim()) {
    params.runGoalRef.current = trimmedGoal
  }
  params.resultRef.current = null
  params.resultProjectPathRef.current = runStartProjectPath
  params.stepsRef.current = []
  params.setReplay({ status: "idle" })
  params.setMotionOpen(true)
  // 已确认过回填目标：标记与确认面板一并收掉（这一次运行的目标已由用户明示认可）。
  params.setGoalFromReplay(false)
  params.setConfirmReplayGoal(false)
  return controller
}

function applyMainControlRunOutcome(
  params: UseMainControlRunActionsParams,
  persistSnapshot: PersistSnapshotFn,
  out: MainControlResult,
  runStartProjectPath: string,
  trimmedGoal: string,
  controller: AbortController,
) {
  const normalizedOut = hasPendingControlSteps(out.steps) ? { ...out, ok: false } : out
  const nextTrace = buildTraceEntries(normalizedOut.steps)
  const nextCancelledAt = out.error && controller.signal.aborted ? Date.now() : null
  const nextError = out.error && !controller.signal.aborted ? out.error : null
  useMainControlRuntimeStore.getState().finishMainRunSuccess(controller, {
    result: normalizedOut,
    steps: normalizedOut.steps,
    trace: nextTrace,
    projectPath: runStartProjectPath,
    error: nextError,
    cancelledAt: nextCancelledAt,
  })
  if (params.mountedRef.current) {
    params.stepsRef.current = normalizedOut.steps
    params.resultRef.current = normalizedOut
    params.resultProjectPathRef.current = runStartProjectPath
    params.setReplay({ status: "idle" })
  }
  if (normalizedOut.drafts.length > 0) {
    params.bumpDataVersion?.()
  }
  persistSnapshot({
    targetProjectPath: runStartProjectPath,
    goal: trimmedGoal,
    ok: normalizedOut.ok,
    stopReason: normalizedOut.error,
    roundsUsed: normalizedOut.roundsUsed,
    finalText: normalizedOut.finalText,
    steps: normalizedOut.steps,
    activities: normalizedOut.activities ?? [],
  })
}

/**
 * 开始执行（RV-12：以回填目标执行必须二次确认）。
 */
async function executeMainControlStart(
  params: UseMainControlRunActionsParams,
  persistSnapshot: PersistSnapshotFn,
  options: {
    confirmedReplayGoal?: boolean
    overrideGoal?: string
    isContinuation?: boolean
    lastGateIntentRef?: RefObject<NovelTaskIntent | undefined>
  } = {},
) {
  const trimmed = (options.overrideGoal ?? params.goal).trim()
  if (!trimmed || params.running || params.deepRunning || params.busyApprovalCallId !== null) return
  if (params.goalFromReplay && !options.confirmedReplayGoal && !options.overrideGoal) {
    params.setConfirmReplayGoal(true)
    return
  }
  if (!params.projectPath) {
    params.setError(params.t("mainControl.noProject"))
    return
  }
  const runStartProjectPath = params.projectPathRef.current
  const controller = resetStateForRunStart(params, trimmed, runStartProjectPath, Boolean(options.isContinuation))
  try {
    const planChapterNumber = resolveValidPlanChapter(params.currentChapterNumber)
    const [wikiPath, runDeepChapterGeneration, planRecord] = await Promise.all([
      resolveWikiPath(params.projectPath, fileExists),
      params.novelMode ? resolveDeepChapterRunner(params.novelConfig) : Promise.resolve(undefined),
      loadOptionalPlanRecord(params.projectPath, planChapterNumber),
    ])
    const quality = createMainControlQualityDeps({
      projectPath: params.projectPath,
      llmConfig: params.llmConfig,
      signal: controller.signal,
    })
    const stageJournal = buildStageJournalRuntime(
      params.projectPath,
      params.novelConfig.stageJournalEnabled,
      params.novelConfig.journalTtlMs,
    )
    if (!isMainRunContextActive(runStartProjectPath, controller) || controller.signal.aborted) {
      return
    }
    const planBlueprint = planRecord?.plan
    useMainControlRuntimeStore.getState().setMainRunPlanBlueprintNotice(
      controller,
      planRecord && planChapterNumber !== undefined
        ? { chapter: planChapterNumber, source: planRecord.source, savedAt: planRecord.savedAt }
        : null,
    )
    const computedGateIntent: NovelTaskIntent | undefined =
      params.goalSource === "chapter-draft-handoff" ? "write_chapter" : undefined
    const gateIntent: NovelTaskIntent | undefined = options.isContinuation
      ? (options.lastGateIntentRef?.current ?? computedGateIntent)
      : computedGateIntent
    if (!options.isContinuation && options.lastGateIntentRef) {
      options.lastGateIntentRef.current = gateIntent
    }
    const out = await runMainControlAgent({
      projectPath: params.projectPath,
      wikiPath,
      goal: trimmed,
      llmConfig: params.llmConfig,
      novelConfig: params.novelConfig,
      buildContextOptions: { offlineMode: params.offlineMode },
      quality,
      runDeepChapterGeneration,
      aiWorkflowMode: resolveAiWorkflowMode(params.aiWorkflowMode),
      intentToolMask: true,
      enableStage2WriteTools: true,
      enableClosureTools: true,
      enableReferenceTools: true,
      enableStewardTools: true,
      stewardAutonomyMode: normalizeMainControlAutonomyMode(params.novelConfig.mainControlAutonomyMode),
      maxRounds: clampMainControlMaxRounds(params.novelConfig.mainControlMaxRounds),
      enableProjectLifecycleTools: params.enableProjectLifecycleTools,
      enableAntigravitySubagentTool: params.enableAntigravitySubagentTool,
      enableUserMcpTools: params.enableUserMcpTools ?? params.novelConfig.enableUserMcpTools === true,
      continueAfterApproval: params.enableAntigravitySubagentTool,
      stageJournal,
      signal: controller.signal,
      onStep: (step) => {
        if (!isMainRunContextActive(runStartProjectPath, controller)) return
        useMainControlRuntimeStore.getState().upsertMainRunStep(controller, step)
        if (params.mountedRef.current) {
          params.stepsRef.current = useMainControlRuntimeStore.getState().runSteps
        }
      },
      gateIntent,
      novelMode: params.novelMode,
      planExecuteActive: false,
      getPlanBlueprint: () => planBlueprint,
      getFallbackParams: () => ({
        ...(planChapterNumber !== undefined ? { chapterNumber: planChapterNumber } : {}),
        ...(planBlueprint ? { planBlueprint } : {}),
      }),
    })
    if (!isMainRunContextActive(runStartProjectPath, controller)) return
    if (!options.isContinuation && options.lastGateIntentRef && out.resolvedIntent) {
      options.lastGateIntentRef.current = out.resolvedIntent
    }
    applyMainControlRunOutcome(params, persistSnapshot, out, runStartProjectPath, trimmed, controller)
  } catch (err) {
    if (!isMainRunContextActive(runStartProjectPath, controller)) return
    if (controller.signal.aborted) {
      useMainControlRuntimeStore.getState().finishMainRunCancelled(controller)
    } else {
      useMainControlRuntimeStore.getState().finishMainRunError(controller, toErrorMessage(err))
    }
  } finally {
    useMainControlRuntimeStore.getState().finishMainRunCleanup(controller)
  }
}

type ApprovalOutcome = Awaited<ReturnType<NonNullable<MainControlResult["approveToolCall"]>>>

function buildApprovedNextResult(
  currentResult: MainControlResult,
  outcome: ApprovalOutcome,
  preApprovalSteps: MainControlStep[],
): { updatedSteps: MainControlStep[]; nextResult: MainControlResult; nextError: string | undefined } {
  let updatedSteps = outcome.step ? upsertStep(preApprovalSteps, outcome.step) : preApprovalSteps
  for (const contStep of outcome.continuationSteps ?? []) {
    updatedSteps = upsertStep(updatedSteps, contStep)
  }
  const hasFailedOrCancelled = updatedSteps.some(
    (step) => step.status === "error" || step.status === "cancelled",
  )
  const hasPendingSteps = hasPendingControlSteps(updatedSteps)
  const nextFinalText = outcome.continuationFinalText?.trim() || currentResult.finalText || ""
  const nextRoundsUsed = (currentResult.roundsUsed ?? 0) + (outcome.continuationRoundsUsed ?? 0)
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
  const nextResult: MainControlResult = {
    ...currentResult,
    finalText: nextFinalText,
    roundsUsed: nextRoundsUsed,
    steps: updatedSteps,
    drafts: outcome.drafts ?? currentResult.drafts,
    ok: nextOk,
    error: nextError,
    ...(nextActivities ? { activities: nextActivities } : {}),
  }
  return { updatedSteps, nextResult, nextError }
}

async function executeApproveStep(
  params: UseMainControlRunActionsParams,
  persistSnapshot: PersistSnapshotFn,
  callId: string,
) {
  const preApprovalResult = params.resultRef.current
  if (
    !preApprovalResult?.approveToolCall ||
    params.busyApprovalCallId ||
    params.running ||
    params.resultProjectPathRef.current !== params.projectPathRef.current
  ) {
    return
  }
  const approvalStartProjectPath = params.projectPathRef.current
  const preApprovalSteps = [...params.stepsRef.current]
  const preApprovalGoal = params.runGoalRef.current || params.goalRef.current.trim()
  const preApprovalDeepActivities = [...params.deepActivities]
  const preApprovalExtraActivities = [...params.extraActivities]
  const approvedStep = preApprovalSteps.find((item) => item.callId === callId)
  const canonicalLifecycleAction = resolveCanonicalProjectLifecycleAction(approvedStep)
  const approvedToolName = canonicalLifecycleAction ?? approvedStep?.name ?? null
  const isProjectSwitchTool = canonicalLifecycleAction !== null
  params.activeApprovalToolRef.current = approvedToolName
  params.setBusyApprovalCallId(callId)
  params.setError(null)
  const approveController = new AbortController()
  params.abortRef.current = approveController
  try {
    const outcome = await preApprovalResult.approveToolCall(callId, approveController.signal)
    if (!params.mountedRef.current || params.abortRef.current !== approveController) return
    if (!isProjectSwitchTool && params.projectPathRef.current !== approvalStartProjectPath) return
    const { updatedSteps, nextResult, nextError } = buildApprovedNextResult(
      preApprovalResult,
      outcome,
      preApprovalSteps,
    )
    persistSnapshot({
      targetProjectPath: approvalStartProjectPath,
      goal: preApprovalGoal,
      ok: nextResult.ok,
      stopReason: nextError,
      roundsUsed: nextResult.roundsUsed,
      finalText: nextResult.finalText,
      steps: updatedSteps,
      activities: mergeSnapshotActivities(nextResult.activities, preApprovalDeepActivities, preApprovalExtraActivities),
    })
    if (outcome.approved) params.bumpDataVersion?.()
    if (params.projectPathRef.current === approvalStartProjectPath) {
      params.stepsRef.current = updatedSteps
      params.resultRef.current = nextResult
      params.resultProjectPathRef.current = approvalStartProjectPath
      params.setSteps(updatedSteps)
      params.setTrace(buildTraceEntries(updatedSteps))
      params.setResult(nextResult)
      if (nextError && !approveController.signal.aborted && (!outcome.ok || Boolean(outcome.continuationError))) {
        params.setError(nextError)
      }
    }
  } catch (err) {
    if (
      isApprovalContextActive(params, approvalStartProjectPath, approveController) &&
      !approveController.signal.aborted
    ) {
      params.setError(toErrorMessage(err))
    }
  } finally {
    if (params.abortRef.current === approveController) {
      params.abortRef.current = null
      params.activeApprovalToolRef.current = null
      if (params.mountedRef.current) params.setBusyApprovalCallId(null)
    }
  }
}

function commitCancelledStepsSnapshot(
  params: UseMainControlRunActionsParams,
  persistSnapshot: PersistSnapshotFn,
  nextSteps: MainControlStep[],
  reason: string,
) {
  params.stepsRef.current = nextSteps
  params.setSteps(nextSteps)
  params.setTrace(buildTraceEntries(nextSteps))
  const currentResult = params.resultRef.current
  const nextResult = currentResult
    ? { ...currentResult, steps: nextSteps, ok: false, error: currentResult.error ?? reason }
    : null
  params.resultRef.current = nextResult
  if (nextResult) params.setResult(nextResult)
  persistSnapshot({
    targetProjectPath: params.projectPathRef.current,
    goal: params.runGoalRef.current || params.goal.trim(),
    ok: false,
    stopReason: nextResult?.error ?? reason,
    roundsUsed: nextResult?.roundsUsed ?? 0,
    finalText: nextResult?.finalText ?? "",
    steps: nextSteps,
    activities: mergeSnapshotActivities(nextResult?.activities, params.deepActivities, params.extraActivities),
  })
}

function executeRejectStep(
  params: UseMainControlRunActionsParams,
  persistSnapshot: PersistSnapshotFn,
  callId: string,
) {
  if (
    params.busyApprovalCallId ||
    params.running ||
    !params.resultRef.current?.rejectToolCall ||
    params.resultProjectPathRef.current !== params.projectPathRef.current
  ) {
    return
  }
  const now = Date.now()
  const reason = params.t("mainControl.stepRejectedReason")
  params.resultRef.current.rejectToolCall(callId, reason)
  const nextSteps = params.stepsRef.current.map((step) =>
    step.callId === callId
      ? { ...step, status: "cancelled" as const, error: reason, finishedAt: now }
      : step,
  )
  commitCancelledStepsSnapshot(params, persistSnapshot, nextSteps, reason)
}

function executeStopRun(
  params: UseMainControlRunActionsParams,
  persistSnapshot: PersistSnapshotFn,
) {
  params.abortRef.current?.abort()
  // 常规运行与深章入口共用同一个「中止」出口（都在跑时一并停）。
  const now = Date.now()
  const runtime = useMainControlRuntimeStore.getState()
  if (runtime.runAbortController || runtime.runRunning) {
    runtime.abortMainRun(now)
  }
  if (params.deepRunning) {
    runtime.abortDeepRun(now)
  }
  if (params.resultProjectPathRef.current === params.projectPathRef.current) {
    const cancelReason = params.t("mainControl.stepCancelledReason")
    let changed = false
    const nextSteps = params.stepsRef.current.map((step) => {
      if (step.status !== "running" && step.status !== "approval_required") return step
      changed = true
      params.resultRef.current?.rejectToolCall?.(step.callId, cancelReason)
      return {
        ...step,
        status: "cancelled" as const,
        error: step.error ?? cancelReason,
        finishedAt: now,
      }
    })
    if (changed) commitCancelledStepsSnapshot(params, persistSnapshot, nextSteps, cancelReason)
  }
  params.setRunning(false)
  params.setCancelledAt(now)
}

function useTraceSnapshotLifecycle(params: UseMainControlRunActionsParams): PersistSnapshotFn {
  const {
    applyGoal,
    extraActivities,
    goal,
    goalRef,
    liveActivities,
    projectPath,
    result,
    resultProjectPathRef,
    setGoalFromReplay,
    setReplay,
    setTrace,
  } = params

  /** 落轨迹快照（单一出口）：activities 由调用方给，保证本次运行与采纳后回填同源。 */
  const persistSnapshot: PersistSnapshotFn = useCallback(
    (input) => {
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
      goal: params.runGoalRef.current || goalRef.current || goal,
      ok: result.ok,
      stopReason: result.error,
      roundsUsed: result.roundsUsed,
      finalText: result.finalText,
      steps: result.steps,
      activities: liveActivities,
    })
  }, [liveActivities, extraActivities, goal, goalRef, params.runGoalRef, persistSnapshot, projectPath, result, resultProjectPathRef])

  // 回放：进面板时载入上一次运行的轨迹快照（缺失 / 损坏 / 可用 三态各自成态）。
  // 若当前项目已有后台保活中的常规运行或刚完成的内存结果，切回面板时绝不用旧快照覆盖实时轨迹。
  useEffect(() => {
    if (!projectPath) return
    const runtimeSnapshot = useMainControlRuntimeStore.getState()
    if (runtimeSnapshot.runRunning || runtimeSnapshot.runResult || runtimeSnapshot.runSteps.length > 0) {
      return
    }
    let cancelled = false
    void loadTraceSnapshot(projectPath).then((loaded) => {
      if (cancelled) return
      const liveRuntime = useMainControlRuntimeStore.getState()
      if (liveRuntime.runRunning || liveRuntime.runResult || liveRuntime.runSteps.length > 0) return
      const next = normalizeTraceReplay(loaded)
      if (next.status !== "ready") {
        setReplay(next)
        return
      }
      setReplay({ status: "ready", snapshot: next.snapshot })
      setTrace(next.snapshot.entries)
      if (!goalRef.current.trim() && next.snapshot.goal) {
        applyGoal(next.snapshot.goal)
        setGoalFromReplay(true)
      }
    })
    return () => {
      cancelled = true
    }
  }, [applyGoal, goalRef, projectPath, setGoalFromReplay, setReplay, setTrace])

  return persistSnapshot
}

export function useMainControlRunActions(params: UseMainControlRunActionsParams) {
  const persistSnapshot = useTraceSnapshotLifecycle(params)
  const paramsRef = useRef(params)
  paramsRef.current = params
  const lastGateIntentRef = useRef<NovelTaskIntent | undefined>(undefined)

  const start = useCallback(
    (options: { confirmedReplayGoal?: boolean; overrideGoal?: string } = {}) =>
      executeMainControlStart(paramsRef.current, persistSnapshot, { ...options, lastGateIntentRef }),
    [persistSnapshot],
  )
  const continueFromMaxRounds = useCallback(() => {
    const cur = paramsRef.current
    if (cur.running || cur.deepRunning || cur.busyApprovalCallId !== null || hasPendingControlSteps(cur.stepsRef.current)) {
      return Promise.resolve()
    }
    const baseGoal = (cur.runGoalRef.current || cur.goalRef.current || cur.goal).trim()
    if (!baseGoal) return Promise.resolve()
    const continuationGoal = buildMaxRoundsContinuationGoal(baseGoal, cur.stepsRef.current)
    return executeMainControlStart(cur, persistSnapshot, {
      confirmedReplayGoal: true,
      overrideGoal: continuationGoal,
      isContinuation: true,
      lastGateIntentRef,
    })
  }, [persistSnapshot])
  const handleApproveStep = useCallback(
    (callId: string) => executeApproveStep(paramsRef.current, persistSnapshot, callId),
    [persistSnapshot],
  )
  const handleRejectStep = useCallback(
    (callId: string) => executeRejectStep(paramsRef.current, persistSnapshot, callId),
    [persistSnapshot],
  )
  const stop = useCallback(
    () => executeStopRun(paramsRef.current, persistSnapshot),
    [persistSnapshot],
  )

  return { start, continueFromMaxRounds, handleApproveStep, handleRejectStep, stop }
}
