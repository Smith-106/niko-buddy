import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { fileExists } from "@/commands/fs"
import type { AgentActivityEvent } from "@/lib/agent/types"
import { resolveAiWorkflowMode } from "@/lib/agent/workflow-mode"
import {
  buildStageJournalRuntime,
  buildTraceEntries,
  buildTraceSnapshot,
  createMainControlQualityDeps,
  loadConfirmedPlanRecord,
  loadTraceSnapshot,
  resolveDeepChapterRunner,
  resolveWikiPath,
  runMainControlAgent,
  saveTraceSnapshot,
  type ConfirmedPlanRecord,
  type MainControlResult,
  type MainControlStep,
  type TraceEntry,
} from "@/lib/novel"
import { toErrorMessage } from "@/lib/utils"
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

export function useMainControlRunActions(params: UseMainControlRunActionsParams) {
  const {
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
  } = params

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
  }, [liveActivities, extraActivities, goal, persistSnapshot, projectPath, result, resultProjectPathRef])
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
  }, [applyGoal, goalRef, projectPath, setGoalFromReplay, setReplay, setTrace])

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

  return { start, handleApproveStep, handleRejectStep, stop }
}
