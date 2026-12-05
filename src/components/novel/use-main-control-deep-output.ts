import type { Dispatch, RefObject, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { buildStageJournalRuntime, resolveDeepChapterRunner, writeDraft } from "@/lib/novel"
import type { DeepChapterGenerationResult } from "@/lib/novel/chapter"
import { toErrorMessage } from "@/lib/utils"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import type { WikiState } from "@/stores/wiki-store"
import {
  inFlightDeepAutoSaveOutputs,
  resolveRealDeepAdoptionGate,
} from "./main-control-view-helpers"

export interface UseMainControlDeepOutputParams {
  bumpDataVersion: () => void
  busyApprovalCallId: string | null
  currentChapterNumber: number | undefined
  deepChapterNumber: number | undefined
  deepOutput: DeepChapterGenerationResult | null
  deepRunning: boolean
  deepSavedDraftId: string | null
  deepSavingDraft: boolean
  goal: string
  goalRef: RefObject<string>
  llmConfig: WikiState["llmConfig"]
  mountedRef: RefObject<boolean>
  novelConfig: WikiState["novelConfig"]
  projectPath: string
  projectPathRef: RefObject<string>
  running: boolean
  setCancelledAt: Dispatch<SetStateAction<number | null>>
  setDeepCopyNote: Dispatch<SetStateAction<string | null>>
  setDeepGatesOpen: Dispatch<SetStateAction<boolean>>
  setDeepSaveNote: Dispatch<SetStateAction<{ text: string; isError: boolean } | null>>
  setDeepSavingDraft: Dispatch<SetStateAction<boolean>>
  setError: Dispatch<SetStateAction<string | null>>
  t: TFunction
}

export function useMainControlDeepOutput(params: UseMainControlDeepOutputParams) {
  const {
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
  } = params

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

  return { startDeepChapter, handleSaveDeepOutputToDrafts, handleCopyDeepOutput }
}
